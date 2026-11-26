import { Router } from "express";
import { createTask, deleteTask, updateTask } from "./task-service.ts";
import type { TaskStore } from "./task-store.ts";

export function taskRouter(tasks: TaskStore) {
  const router = Router();

  router.get("/", (_req, res) => {
    res.json(tasks.list());
  });

  router.post("/", (req, res) => {
    const result = createTask(tasks, req.body);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.status(201).json(result.value);
  });

  // ?cascade=true：完成父任务时一并完成子任务；?cascade=false：只完成父任务本身。
  router.patch("/:id", (req, res) => {
    const flag = req.query.cascade;
    if (flag !== undefined && flag !== "true" && flag !== "false") {
      return res.status(400).json({ error: "cascade 只能是 true 或 false。" });
    }
    const cascade = flag === undefined ? undefined : flag === "true";
    const result = updateTask(tasks, req.params.id, req.body, { cascade });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json(result.value.task);
  });

  // 删除任务时一并删除其子任务。
  router.delete("/:id", (req, res) => {
    const result = deleteTask(tasks, req.params.id);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.sendStatus(204);
  });

  return router;
}
