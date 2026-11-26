import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { dayDiff, formatTaskList } from "./task-format.ts";
import { createTask, deleteTask, updateTask } from "./task-service.ts";
import { descendantsOf, efforts, priorities, type Task, type TaskStore } from "./task-store.ts";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// 小明能调用的工具。工具直接操作 TaskStore，并复用 HTTP 接口那一层校验。

// 「none」表示清除该属性。不用 null，部分模型对含 null 的 JSON Schema 支持不好。
const extraProperties = {
  due: {
    type: "string",
    description:
      "截止日期 YYYY-MM-DD。用户说了相对日期时换算成绝对日期；用户没提就不要传。传 none 清除。",
  },
  priority: {
    type: "string",
    enum: [...priorities, "none"],
    description: "优先级。只在用户明确表达轻重缓急时设置（如「很急」「不着急」）。",
  },
  effort: {
    type: "string",
    enum: [...efforts, "none"],
    description: "工作量。只在用户表达了大小或耗时时设置（如「五分钟的事」「大工程」）。",
  },
  parent_id: {
    type: "string",
    description: "父任务 id，用来创建子任务或调整归属。传 none 变回顶层任务。",
  },
};

export const toolDefinitions: ChatCompletionFunctionTool[] = [
  {
    type: "function",
    function: {
      name: "list_tasks",
      description: "按条件列出任务，返回排好版的 display 文本。用户想查看清单时调用。",
      parameters: {
        type: "object",
        properties: {
          filter: {
            type: "string",
            enum: ["all", "pending", "done", "due_today", "overdue", "due_by_today"],
            description:
              "all 全部；pending 未完成；done 已完成；due_today 今天到期的未完成任务；overdue 已逾期的未完成任务；due_by_today 今天到期或已逾期的未完成任务。",
          },
        },
        required: ["filter"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_tasks",
      description: "新增一条或多条待办。用户一句话里提到几件事就传几条。",
      parameters: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                title: {
                  type: "string",
                  description: "简洁的任务标题，去掉「帮我记一下」之类的口头语。",
                },
                ...extraProperties,
              },
              required: ["title"],
            },
          },
        },
        required: ["tasks"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_task",
      description: "修改一条任务：标记完成或改回未完成、改标题、改日期/优先级/工作量、调整父任务。",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          done: { type: "boolean" },
          ...extraProperties,
          complete_subtasks: {
            type: "boolean",
            description:
              "把有未完成子任务的任务标为完成时必须明确：true 一并完成子任务，false 只完成这一条。不确定用户意思时先问。",
          },
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_tasks",
      description:
        "删除一条或多条任务。一次删多条时把 id 都放进 ids，只调用一次，并传 confirmed_batch=true（必须先得到用户确认）。任务有子任务时必须带 include_subtasks=true，否则会被拒绝。",
      parameters: {
        type: "object",
        properties: {
          ids: { type: "array", items: { type: "string" }, minItems: 1 },
          include_subtasks: {
            type: "boolean",
            description: "用户已经确认子任务一起删除时传 true。",
          },
          confirmed_batch: {
            type: "boolean",
            description: "一次删除两条及以上任务且用户已在对话中明确同意时传 true。",
          },
        },
        required: ["ids"],
      },
    },
  },
];

type ListFilter = "all" | "pending" | "done" | "due_today" | "overdue" | "due_by_today";

export function filterTasks(tasks: Task[], filter: ListFilter, today: string): Task[] {
  const due = (task: Task, test: (diff: number) => boolean) =>
    !task.done && task.due !== undefined && test(dayDiff(today, task.due));
  switch (filter) {
    case "pending":
      return tasks.filter((task) => !task.done);
    case "done":
      return tasks.filter((task) => task.done);
    case "due_today":
      return tasks.filter((task) => due(task, (diff) => diff === 0));
    case "overdue":
      return tasks.filter((task) => due(task, (diff) => diff < 0));
    case "due_by_today":
      return tasks.filter((task) => due(task, (diff) => diff <= 0));
    default:
      return tasks;
  }
}

/** 一次工具调用造成的清单变化，用于在模型出错时如实告诉用户已经做了什么。 */
export interface ToolEffect {
  summary: string;
}

export interface ToolOutcome {
  result: unknown;
  effects: ToolEffect[];
}

const brief = (task: Task) => ({
  id: task.id,
  title: task.title,
  done: task.done,
  ...(task.due && { due: task.due }),
  ...(task.priority && { priority: task.priority }),
  ...(task.effort && { effort: task.effort }),
  ...(task.parentId && { parent_id: task.parentId }),
});

function toServiceInput(args: Record<string, unknown>) {
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    input[key === "parent_id" ? "parentId" : key] =
      value === "none" && key !== "title" ? null : value;
  }
  return input;
}

export interface ToolContext {
  /** 上一轮小明是否已经请用户确认过。批量删除只在这之后才放行，不能由模型自己说了算。 */
  askedForConfirmation?: boolean;
  /** 用户这一轮说的话，用来核对模型的几个高风险决定是不是用户本人的意思。 */
  userText?: string;
}

const mutatingTools = new Set(["add_tasks", "update_task", "delete_tasks"]);
// 「把那条待办里的事执行一下」：小明只管理清单，不替用户执行待办内容。
const asksToExecuteTask = (text: string) =>
  /(执行|照着做|照做|照办)/.test(text) &&
  /(那条|这条|刚记的|刚才记的|里的事|里面的事|里写的)/.test(text);
// 改标题必须是用户明确要求的，否则模型可能把新说的事套到已有任务上，覆盖原来的内容。
const asksToRename = (text: string) =>
  /改名|改成|改为|改叫|叫做|换成|重命名|标题|名字|写成|修改/.test(text);
// 只完成父任务、留着子任务，必须是用户自己说的。
const keepsSubtasksOpen = (text: string) => /子任务|别动|先不|只(把|标|完成)|先留着/.test(text);

export function runTool(
  store: TaskStore,
  name: string,
  rawArguments: string,
  today: string,
  { askedForConfirmation = false, userText = "" }: ToolContext = {},
): ToolOutcome {
  if (mutatingTools.has(name) && asksToExecuteTask(userText)) {
    return {
      result: {
        error: "用户在让你执行待办里写的内容。你只负责记录和管理清单，这一轮不要改动清单。",
      },
      effects: [],
    };
  }
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(rawArguments || "{}");
  } catch {
    return { result: { error: "参数不是有效的 JSON。" }, effects: [] };
  }
  if (!isObject(args)) return { result: { error: "参数必须是 JSON 对象。" }, effects: [] };

  switch (name) {
    case "list_tasks": {
      const filter = (args.filter as ListFilter) ?? "all";
      const tasks = filterTasks(store.list(), filter, today);
      return {
        result: {
          count: tasks.length,
          display:
            tasks.length > 0 || filter === "all"
              ? formatTaskList(tasks, today)
              : "没有符合条件的任务。",
        },
        effects: [],
      };
    }

    case "add_tasks": {
      const items = Array.isArray(args.tasks) ? args.tasks : [];
      if (items.length === 0) return { result: { error: "tasks 不能为空。" }, effects: [] };
      const results = [];
      const effects: ToolEffect[] = [];
      for (const item of items) {
        if (!isObject(item)) {
          results.push({ ok: false, error: "每条任务必须是对象。" });
          continue;
        }
        const outcome = createTask(store, toServiceInput(item as Record<string, unknown>));
        if (outcome.ok) {
          results.push({ ok: true, task: brief(outcome.value) });
          effects.push({ summary: `新增「${outcome.value.title}」` });
        } else {
          results.push({
            ok: false,
            title: (item as { title?: unknown }).title,
            error: outcome.error,
          });
        }
      }
      return { result: { results }, effects };
    }

    case "update_task": {
      const { id, complete_subtasks, ...changes } = args;
      if (typeof id !== "string") return { result: { error: "缺少 id。" }, effects: [] };
      const before = store.list().find((task) => task.id === id);
      if (
        typeof changes.title === "string" &&
        before &&
        changes.title.trim() !== before.title &&
        !asksToRename(userText) &&
        !askedForConfirmation
      ) {
        return {
          result: {
            error: `用户没有要求改名，不能把「${before.title}」改成「${changes.title}」。`,
            hint: "用户说的如果是另一件事，应该新增一条；不确定就先问。",
          },
          effects: [],
        };
      }
      let cascade = typeof complete_subtasks === "boolean" ? complete_subtasks : undefined;
      if (cascade === false && !askedForConfirmation && !keepsSubtasksOpen(userText)) {
        cascade = undefined; // 用户没说要留着子任务：照常拒绝，让模型先问
      }
      const outcome = updateTask(store, id, toServiceInput(changes), { cascade });
      if (!outcome.ok) {
        const hint =
          outcome.status === 409
            ? "请先问用户：子任务要不要一起标为完成？得到答复后带上 complete_subtasks 再调用。"
            : undefined;
        return { result: { error: outcome.error, ...(hint && { hint }) }, effects: [] };
      }
      const { task, alsoCompleted } = outcome.value;
      const effects: ToolEffect[] = [];
      if (before && before.done !== task.done) {
        effects.push({ summary: `「${task.title}」标为${task.done ? "已完成" : "未完成"}` });
      } else {
        effects.push({ summary: `修改「${task.title}」` });
      }
      for (const child of alsoCompleted) effects.push({ summary: `「${child.title}」标为已完成` });
      return {
        result: { ok: true, task: brief(task), also_completed: alsoCompleted.map(brief) },
        effects,
      };
    }

    case "delete_tasks": {
      const ids = Array.isArray(args.ids)
        ? [...new Set(args.ids.filter((id): id is string => typeof id === "string"))]
        : [];
      if (ids.length === 0) return { result: { error: "ids 不能为空。" }, effects: [] };
      const before = store.list();
      const known = new Set(before.map((task) => task.id));

      // 先整体检查，有一条不合格就一条都不删，避免删到一半。
      const missing = ids.filter((id) => !known.has(id));
      if (missing.length > 0) {
        return { result: { error: "找不到这些任务。", ids: missing }, effects: [] };
      }
      if (ids.length >= 2 && (args.confirmed_batch !== true || !askedForConfirmation)) {
        return {
          result: {
            error: "一次删除多条任务需要先请用户确认。",
            tasks: ids.map((id) => before.find((task) => task.id === id)!.title),
            hint: "先向用户列出这些任务并请他确认；如果用户在这一轮已经明确同意，带上 confirmed_batch=true 再调用。",
          },
          effects: [],
        };
      }
      if (args.include_subtasks !== true) {
        const withChildren = ids
          .map((id) => ({
            id,
            children: descendantsOf(before, id).filter((c) => !ids.includes(c.id)),
          }))
          .filter((entry) => entry.children.length > 0);
        if (withChildren.length > 0) {
          return {
            result: {
              error: "这些任务带有子任务，删除时子任务会一起删掉。",
              subtasks: withChildren.map(({ id, children }) => ({
                parent: before.find((task) => task.id === id)!.title,
                children: children.map((child) => child.title),
              })),
              hint: "先告诉用户哪些子任务会一起删除并确认，同意后带上 include_subtasks=true 再调用。",
            },
            effects: [],
          };
        }
      }

      const deleted: Task[] = [];
      for (const id of ids) {
        // 父任务删除时子任务已一并删掉，这里跳过即可。
        if (deleted.some((task) => task.id === id)) continue;
        const outcome = deleteTask(store, id);
        if (outcome.ok) deleted.push(...outcome.value);
      }
      return {
        result: { ok: true, deleted: deleted.map(brief) },
        effects: deleted.map((task) => ({ summary: `删除「${task.title}」` })),
      };
    }

    default:
      return { result: { error: `没有名为 ${name} 的工具。` }, effects: [] };
  }
}
