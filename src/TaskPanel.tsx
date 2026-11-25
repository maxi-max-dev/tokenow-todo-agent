import { useState } from "react";
import type { Task } from "../server/task-store.ts";

const priorityLabel = { high: "高", medium: "中", low: "低" } as const;
const effortLabel = { small: "小", medium: "中", large: "大" } as const;
const priorityRank: Record<string, number> = { high: 0, medium: 1, low: 2 };

function localToday() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function dueLabel(due: string, today: string) {
  const diff = Math.round((Date.parse(due) - Date.parse(today)) / 86_400_000);
  if (diff < 0) return { text: `逾期 ${-diff} 天`, tone: "overdue" };
  if (diff === 0) return { text: "今天", tone: "today" };
  if (diff === 1) return { text: "明天", tone: "" };
  return { text: due.slice(5).replace("-", "/"), tone: "" };
}

function byUrgency(a: Task, b: Task) {
  const dueA = a.due ?? "9999";
  const dueB = b.due ?? "9999";
  if (dueA !== dueB) return dueA < dueB ? -1 : 1;
  return (priorityRank[a.priority ?? ""] ?? 3) - (priorityRank[b.priority ?? ""] ?? 3);
}

function TaskRow({ task, all, today }: { task: Task; all: Task[]; today: string }) {
  const children = all.filter((child) => child.parentId === task.id);
  const due = task.due && !task.done ? dueLabel(task.due, today) : undefined;
  const priority = task.priority && priorityLabel[task.priority];
  const effort = task.effort && effortLabel[task.effort];
  return (
    <li>
      <div className={task.done ? "task done" : "task"}>
        <span className="check" aria-label={task.done ? "已完成" : "未完成"} />
        <span className="title">{task.title}</span>
        {children.length > 0 && (
          <span className="tag">
            {children.filter((child) => child.done).length}/{children.length}
          </span>
        )}
        {priority && !task.done && <span className={`tag p-${task.priority}`}>{priority}</span>}
        {effort && !task.done && <span className="tag">{effort}</span>}
        {due && <span className={`tag ${due.tone}`}>{due.text}</span>}
      </div>
      {children.length > 0 && (
        <ul>
          {children.map((child) => (
            <TaskRow key={child.id} task={child} all={all} today={today} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function TaskPanel({ tasks }: { tasks: Task[] }) {
  const [showDone, setShowDone] = useState(false);
  const today = localToday();
  const ids = new Set(tasks.map((task) => task.id));
  const roots = tasks.filter((task) => !task.parentId || !ids.has(task.parentId));
  const open = roots.filter((task) => !task.done).sort(byUrgency);
  const done = roots.filter((task) => task.done);
  const openCount = tasks.filter((task) => !task.done).length;

  return (
    <aside className="tasks" aria-label="任务清单">
      <h2>
        待办 <span>{openCount}</span>
      </h2>
      {open.length === 0 ? (
        <p className="empty">{tasks.length === 0 ? "还没有任务" : "全部完成"}</p>
      ) : (
        <ul>
          {open.map((task) => (
            <TaskRow key={task.id} task={task} all={tasks} today={today} />
          ))}
        </ul>
      )}
      {done.length > 0 && (
        <>
          <button
            className="toggle"
            onClick={() => setShowDone(!showDone)}
            aria-expanded={showDone}
          >
            已完成 {tasks.length - openCount} {showDone ? "▴" : "▾"}
          </button>
          {showDone && (
            <ul>
              {done.map((task) => (
                <TaskRow key={task.id} task={task} all={tasks} today={today} />
              ))}
            </ul>
          )}
        </>
      )}
    </aside>
  );
}
