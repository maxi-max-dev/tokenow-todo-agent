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

/**
 * 只渲染同一状态（待办或已完成）的任务树。子任务和父任务状态不同时，
 * 它在自己那一段里单独成行并注明属于谁，不会被藏进另一段。
 */
function renderSection(section: Task[], all: Task[], today: string, order: Map<string, number>) {
  const inSection = new Set(section.map((task) => task.id));
  const visited = new Set<string>();
  const lines: string[] = [];

  const walk = (task: Task, depth: number) => {
    if (visited.has(task.id)) return; // 防止手工改坏的文件里出现父子成环
    visited.add(task.id);
    const parent =
      depth === 0 && task.parentId ? all.find((p) => p.id === task.parentId) : undefined;
    lines.push(line(task, today, depth) + (parent ? `（属于「${parent.title}」）` : ""));
    for (const child of section.filter((c) => c.parentId === task.id)) walk(child, depth + 1);
  };

  const roots = section.filter((task) => !task.parentId || !inSection.has(task.parentId));
  roots.sort((a, b) => (a.done ? order.get(a.id)! - order.get(b.id)! : compareOpen(a, b, order)));
  for (const task of roots) walk(task, 0);
  for (const task of section) walk(task, 0); // 成环的任务没有根，兜底单独列出
  return lines;
}

export function formatTaskList(tasks: Task[], today: string): string {
  if (tasks.length === 0) return "清单是空的。";
  const order = new Map(tasks.map((task, index) => [task.id, index]));
  const open = tasks.filter((task) => !task.done);
  const done = tasks.filter((task) => task.done);

  const sections: string[] = [];
  if (open.length > 0) {
    sections.push(
      [`待办（${open.length}）`, ...renderSection(open, tasks, today, order)].join("\n"),
    );
  }
  if (done.length > 0) {
    sections.push(
      [`已完成（${done.length}）`, ...renderSection(done, tasks, today, order)].join("\n"),
    );
  }
  return sections.join("\n\n");
}
