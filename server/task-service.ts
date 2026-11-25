import { z } from "zod";
import {
  descendantsOf,
  efforts,
  priorities,
  wouldCreateCycle,
  type Task,
  type TaskChanges,
  type TaskStore,
} from "./task-store.ts";

// HTTP 接口和智能体工具共用这一层校验，保证两条入口写进清单的数据规则一致。

const title = z.string().trim().min(1).max(200);
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(value + "T00:00:00Z");
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
  });

const extras = {
  due: isoDate.nullable().optional(),
  priority: z.enum(priorities).nullable().optional(),
  effort: z.enum(efforts).nullable().optional(),
  parentId: z.string().min(1).nullable().optional(),
};

export const createTaskSchema = z.strictObject({ title, ...extras });
export const updateTaskSchema = z
  .strictObject({ title: title.optional(), done: z.boolean().optional(), ...extras })
  .refine((changes) => Object.values(changes).some((value) => value !== undefined));

export type CreateTaskInput = z.input<typeof createTaskSchema>;
export type UpdateTaskInput = z.input<typeof updateTaskSchema>;

export type ServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 404 | 409; error: string };

const fail = (status: 400 | 404 | 409, error: string) => ({ ok: false, status, error }) as const;
const notFound = fail(404, "找不到这条任务。");

export function createTask(store: TaskStore, input: unknown): ServiceResult<Task> {
  const parsed = createTaskSchema.safeParse(input);
  if (!parsed.success) {
    return fail(400, "请提供 1 至 200 个字符的任务标题；日期用 YYYY-MM-DD。");
  }
  const { title, ...rest } = parsed.data;
  if (rest.parentId && !store.list().some((task) => task.id === rest.parentId)) {
    return fail(400, "父任务不存在。");
  }
  return { ok: true, value: store.create(title, rest) };
}

export interface UpdateOptions {
  /** 把有未完成子任务的任务标为完成时，是否一并完成子任务。不传时拒绝并返回 409。 */
  cascade?: boolean;
}

export function updateTask(
  store: TaskStore,
  id: string,
  input: unknown,
  { cascade }: UpdateOptions = {},
): ServiceResult<{ task: Task; alsoCompleted: Task[] }> {
  const parsed = updateTaskSchema.safeParse(input);
  if (!parsed.success)
    return fail(400, "请提供有效的 title、done、due、priority、effort 或 parentId 字段。");
  const changes: TaskChanges = parsed.data;

  const tasks = store.list();
  if (!tasks.some((task) => task.id === id)) return notFound;

  if (changes.parentId) {
    if (!tasks.some((task) => task.id === changes.parentId)) return fail(400, "父任务不存在。");
    if (wouldCreateCycle(tasks, id, changes.parentId)) {
      return fail(400, "不能把任务挂到它自己或它的子任务下面。");
    }
  }

  let alsoCompleted: Task[] = [];
  if (changes.done === true) {
    const pending = descendantsOf(tasks, id).filter((task) => !task.done);
    if (pending.length > 0 && cascade === undefined) {
      return fail(409, `这条任务还有 ${pending.length} 个未完成的子任务。`);
    }
    if (cascade) {
      alsoCompleted = pending.map((task) => store.update(task.id, { done: true })!);
    }
  }

  const task = store.update(id, changes)!;
  return { ok: true, value: { task, alsoCompleted } };
}

export function deleteTask(store: TaskStore, id: string): ServiceResult<Task[]> {
  const removed = store.remove(id);
  return removed.length > 0 ? { ok: true, value: removed } : notFound;
}
