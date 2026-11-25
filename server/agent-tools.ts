import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { dayDiff, formatTaskList } from "./task-format.ts";
import { createTask, deleteTask, updateTask } from "./task-service.ts";
import { efforts, priorities, type Task, type TaskStore } from "./task-store.ts";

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
      name: "delete_task",
      description: "删除一条任务，它的子任务会一起删除。",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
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

export function runTool(
  store: TaskStore,
  name: string,
  rawArguments: string,
  today: string,
): ToolOutcome {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(rawArguments || "{}");
  } catch {
    return { result: { error: "参数不是有效的 JSON。" }, effects: [] };
  }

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
      const cascade = typeof complete_subtasks === "boolean" ? complete_subtasks : undefined;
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

    case "delete_task": {
      if (typeof args.id !== "string") return { result: { error: "缺少 id。" }, effects: [] };
      const outcome = deleteTask(store, args.id);
      if (!outcome.ok) return { result: { error: outcome.error }, effects: [] };
      return {
        result: { ok: true, deleted: outcome.value.map(brief) },
        effects: outcome.value.map((task) => ({ summary: `删除「${task.title}」` })),
      };
    }

    default:
      return { result: { error: `没有名为 ${name} 的工具。` }, effects: [] };
  }
}
