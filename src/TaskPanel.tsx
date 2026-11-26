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

interface RowProps {
  task: Task;
  all: Task[];
  section: Task[];
  today: string;
  seen: Set<string>;
}

/** 只展开同一状态的子任务；父任务状态不同的子任务在自己那一段单独显示，并注明属于谁。 */
function TaskRow({ task, all, section, today, seen }: RowProps) {
  seen.add(task.id);
  const children = all.filter((child) => child.parentId === task.id);
  const shown = section.filter((child) => child.parentId === task.id && !seen.has(child.id));
  const parent =
    task.parentId && !section.some((p) => p.id === task.parentId)
      ? all.find((p) => p.id === task.parentId)
      : undefined;
  const due = task.due && !task.done ? dueLabel(task.due, today) : undefined;
  const priority = task.priority && priorityLabel[task.priority];
  const effort = task.effort && effortLabel[task.effort];
  return (
    <li>
      <div className={task.done ? "task done" : "task"}>
        <span className="check" aria-label={task.done ? "已完成" : "未完成"} />
        <span className="title">
          {task.title}
          {parent && <span className="parent"> · {parent.title}</span>}
        </span>
        {children.length > 0 && (
          <span className="tag">
            {children.filter((child) => child.done).length}/{children.length}
          </span>
        )}
        {priority && !task.done && <span className={`tag p-${task.priority}`}>{priority}</span>}
        {effort && !task.done && <span className="tag">{effort}</span>}
        {due && <span className={`tag ${due.tone}`}>{due.text}</span>}
      </div>
      {shown.length > 0 && (
        <ul>
          {shown.map((child) => (
            <TaskRow
              key={child.id}
              task={child}
              all={all}
              section={section}
              today={today}
              seen={seen}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function Section({ section, all, today }: { section: Task[]; all: Task[]; today: string }) {
  const ids = new Set(section.map((task) => task.id));
  const roots = section.filter((task) => !task.parentId || !ids.has(task.parentId));
  const seen = new Set<string>();
  return (
    <ul>
      {roots.map((task) => (
        <TaskRow key={task.id} task={task} all={all} section={section} today={today} seen={seen} />
      ))}
    </ul>
  );
}

export function TaskPanel({ tasks }: { tasks: Task[] }) {
  const [showDone, setShowDone] = useState(false);
  const today = localToday();
  const open = tasks.filter((task) => !task.done).sort(byUrgency);
  const done = tasks.filter((task) => task.done);

  return (
    <aside className="tasks" aria-label="任务清单">
      <h2>
        待办 <span>{open.length}</span>
      </h2>
      {open.length === 0 ? (
        <p className="empty">{tasks.length === 0 ? "还没有任务" : "全部完成"}</p>
      ) : (
        <Section section={open} all={tasks} today={today} />
      )}
      {done.length > 0 && (
        <>
          <button
            className="toggle"
            onClick={() => setShowDone(!showDone)}
            aria-expanded={showDone}
          >
            已完成 {done.length} {showDone ? "▴" : "▾"}
          </button>
          {showDone && <Section section={done} all={tasks} today={today} />}
        </>
      )}
    </aside>
  );
}
