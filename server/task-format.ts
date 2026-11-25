import type { Effort, Priority, Task } from "./task-store.ts";

// 把清单排成给人看的文本：先列要处理的（逾期 → 今天 → 之后 → 无日期），再列已完成。

const priorityLabel: Record<Priority, string> = { high: "高优先", medium: "中优先", low: "低优先" };
const effortLabel: Record<Effort, string> = { small: "小", medium: "中", large: "大" };
const priorityRank: Record<string, number> = { high: 0, medium: 1, low: 2 };

export function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86_400_000);
}

export function describeDue(due: string, today: string): string {
  const diff = dayDiff(today, due);
  if (diff < 0) return `已逾期 ${-diff} 天（${due}）`;
  if (diff === 0) return "今天到期";
  if (diff === 1) return "明天到期";
  if (diff === 2) return "后天到期";
  return `${due} 到期`;
}

function details(task: Task, today: string): string {
  const parts: string[] = [];
  if (task.due) parts.push(describeDue(task.due, today));
  if (task.priority && task.priority in priorityLabel) parts.push(priorityLabel[task.priority]);
  if (task.effort && task.effort in effortLabel) parts.push(`工作量${effortLabel[task.effort]}`);
  return parts.length > 0 ? "  · " + parts.join(" · ") : "";
}

function line(task: Task, today: string, depth: number): string {
  const indent = "    ".repeat(depth);
  return `${indent}${task.done ? "☑" : "☐"} ${task.title}${details(task, today)}`;
}

/** 待办在前，排序：逾期/有日期的按日期，其次优先级，最后按创建顺序。 */
function compareOpen(a: Task, b: Task, order: Map<string, number>) {
  const dueA = a.due ?? "9999-99-99";
  const dueB = b.due ?? "9999-99-99";
  if (dueA !== dueB) return dueA < dueB ? -1 : 1;
  const rankA = priorityRank[a.priority ?? ""] ?? 3;
  const rankB = priorityRank[b.priority ?? ""] ?? 3;
  if (rankA !== rankB) return rankA - rankB;
  return order.get(a.id)! - order.get(b.id)!;
}

function renderTree(roots: Task[], all: Task[], today: string, depth = 0): string[] {
  const lines: string[] = [];
  for (const task of roots) {
    lines.push(line(task, today, depth));
    const children = all.filter((child) => child.parentId === task.id);
    lines.push(...renderTree(children, all, today, depth + 1));
  }
  return lines;
}

export function formatTaskList(tasks: Task[], today: string): string {
  if (tasks.length === 0) return "清单是空的。";
  const order = new Map(tasks.map((task, index) => [task.id, index]));
  const ids = new Set(tasks.map((task) => task.id));
  // 父任务不在本次列表中时（例如按条件筛选），子任务按顶层显示。
  const isRoot = (task: Task) => !task.parentId || !ids.has(task.parentId);

  const open = tasks.filter((task) => isRoot(task) && !task.done);
  open.sort((a, b) => compareOpen(a, b, order));
  const done = tasks.filter((task) => isRoot(task) && task.done);

  const sections: string[] = [];
  if (open.length > 0) {
    const count = tasks.filter((task) => !task.done).length;
    sections.push([`待办（${count}）`, ...renderTree(open, tasks, today)].join("\n"));
  }
  if (done.length > 0) {
    const count = tasks.filter((task) => task.done).length;
    sections.push([`已完成（${count}）`, ...renderTree(done, tasks, today)].join("\n"));
  }
  return sections.join("\n\n");
}
