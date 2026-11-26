import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

// 只校验三个必需字段；其余字段原样保留，兼容旧文件和手工加入的扩展字段。
const storedTask = z.looseObject({ id: z.string(), title: z.string(), done: z.boolean() });
const taskList = z.array(storedTask);

export const priorities = ["high", "medium", "low"] as const;
export const efforts = ["small", "medium", "large"] as const;
export type Priority = (typeof priorities)[number];
export type Effort = (typeof efforts)[number];

export type Task = z.infer<typeof storedTask> & {
  due?: string;
  priority?: Priority;
  effort?: Effort;
  parentId?: string;
};

/** 可选属性。create 时省略即不写入；update 时传 null 表示清除。 */
export interface TaskExtras {
  due?: string | null;
  priority?: Priority | null;
  effort?: Effort | null;
  parentId?: string | null;
}
export type TaskChanges = TaskExtras & { title?: string; done?: boolean };

export interface TaskStore {
  list(): Task[];
  create(title: string, extras?: TaskExtras): Task;
  update(id: string, changes: TaskChanges): Task | undefined;
  /** 删除任务及其全部子任务，返回被删除的任务；任务不存在时返回空数组。 */
  remove(id: string): Task[];
}

/** 收集 id 的全部后代（不含自身）。 */
export function descendantsOf(tasks: Task[], id: string): Task[] {
  const result: Task[] = [];
  const queue = [id];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const task of tasks) {
      if (task.parentId === current && !result.includes(task)) {
        result.push(task);
        queue.push(task.id);
      }
    }
  }
  return result;
}

/** 把 id 挂到 parentId 下面是否会形成环（包括挂到自己身上）。 */
export function wouldCreateCycle(tasks: Task[], id: string, parentId: string): boolean {
  return parentId === id || descendantsOf(tasks, id).some((task) => task.id === parentId);
}

function applyChanges(task: Record<string, unknown>, changes: TaskChanges) {
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    if (value === null) delete task[key];
    else task[key] = value;
  }
}

export function createJsonTaskStore(filename: string): TaskStore {
  function list(): Task[] {
    if (!existsSync(filename)) return [];
    return taskList.parse(JSON.parse(readFileSync(filename, "utf8"))) as Task[];
  }

  // 同一服务进程内同步完成读写；替换文件前，原清单始终完整可读。
  function save(tasks: Task[]) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(tasks, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  return {
    list,

    create(title, extras = {}) {
      const task: Task = { id: randomUUID(), title, done: false };
      applyChanges(task, extras);
      save([...list(), task]);
      return task;
    },

    update(id, changes) {
      const tasks = list();
      const task = tasks.find((item) => item.id === id);
      if (!task) return undefined;

      applyChanges(task, changes);
      save(tasks);
      return task;
    },

    remove(id) {
      const tasks = list();
      const target = tasks.find((task) => task.id === id);
      if (!target) return [];

      const removed = [target, ...descendantsOf(tasks, id)];
      save(tasks.filter((task) => !removed.includes(task)));
      return removed;
    },
  };
}
