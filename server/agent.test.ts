import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import OpenAI from "openai";
import { claimsChange, createAgent, stripReasoning, type ModelClient } from "./agent.ts";
import { filterTasks, runTool } from "./agent-tools.ts";
import { formatTaskList } from "./task-format.ts";
import { createTask, updateTask } from "./task-service.ts";
import { createJsonTaskStore } from "./task-store.ts";

// 这些测试不调用真实模型：用脚本化的假客户端回放模型的工具调用，检查工具执行和清单状态。

const today = "2026-11-26";
const fixedNow = () => new Date("2026-11-26T09:00:00+08:00");

async function tempStore(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return createJsonTaskStore(join(directory, "tasks.json"));
}

type Step = { tools?: [string, unknown][]; text?: string } | Error;

/** 按顺序返回预设回复的假模型，并记录每次收到的请求。 */
function scriptedClient(steps: Step[]) {
  const requests: { messages: { role: string; content?: unknown }[] }[] = [];
  let index = 0;
  const client = {
    chat: {
      completions: {
        async create(body: { messages: { role: string; content?: unknown }[] }) {
          requests.push(structuredClone(body));
          const step = steps[index++];
          if (step instanceof Error) throw step;
          if (!step) throw new Error("脚本已用完");
          return {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: step.text ?? null,
                  tool_calls: step.tools?.map(([name, args], i) => ({
                    id: `call_${index}_${i}`,
                    type: "function",
                    function: { name, arguments: JSON.stringify(args) },
                  })),
                },
              },
            ],
          };
        },
      },
    },
  } as unknown as ModelClient;
  return { client, requests };
}

test("验收对话：新增、查看、完成、删除", async (t) => {
  const tasks = await tempStore(t);
  const run = async (steps: Step[]) => {
    const { client } = scriptedClient(steps);
    return createAgent({ tasks, getClient: () => client, model: "fake", now: fixedNow })([
      { role: "user", content: "…" },
    ]);
  };

  await run([
    { tools: [["add_tasks", { tasks: [{ title: "买牛奶" }] }]] },
    { text: "已记下：买牛奶" },
  ]);
  await run([
    { tools: [["add_tasks", { tasks: [{ title: "取快递" }] }]] },
    { text: "已记下：取快递" },
  ]);
  assert.deepEqual(
    tasks.list().map((task) => [task.title, task.done]),
    [
      ["买牛奶", false],
      ["取快递", false],
    ],
  );

  const [milk, parcel] = tasks.list();
  await run([{ tools: [["update_task", { id: milk.id, done: true }]] }, { text: "好的" }]);
  await run([{ tools: [["delete_tasks", { ids: [parcel.id] }]] }, { text: "删掉了" }]);
  assert.deepEqual(tasks.list(), [{ ...milk, done: true }]);
});

test("每轮把今天的日期和最新清单放进系统提示词", async (t) => {
  const tasks = await tempStore(t);
  tasks.create("买牛奶", { due: "2026-11-27" });
  const { client, requests } = scriptedClient([{ text: "你好" }]);
  await createAgent({ tasks, getClient: () => client, model: "fake", now: fixedNow })([
    { role: "user", content: "你好" },
  ]);
  const system = String(requests[0].messages[0].content);
  assert.match(system, /2026-11-26 周四 今天/);
  assert.match(system, /2026-11-27 周五 明天/);
  assert.match(system, /「买牛奶」 \| 截止 2026-11-27/);
});

test("工具结果会回传给模型，模型可以连续调用多次", async (t) => {
  const tasks = await tempStore(t);
  const { client, requests } = scriptedClient([
    { tools: [["list_tasks", { filter: "all" }]] },
    { tools: [["add_tasks", { tasks: [{ title: "洗衣服" }, { title: "拖地" }] }]] },
    { text: "记好了两条" },
  ]);
  const answer = await createAgent({ tasks, getClient: () => client, model: "fake" })([
    { role: "user", content: "帮我记一下洗衣服和拖地" },
  ]);
  assert.equal(answer, "记好了两条");
  assert.equal(requests.length, 3);
  const toolMessage = requests[1].messages.at(-1)!;
  assert.equal(toolMessage.role, "tool");
  assert.match(String(toolMessage.content), /清单是空的/);
  assert.deepEqual(
    tasks.list().map((task) => task.title),
    ["洗衣服", "拖地"],
  );
});

test("DeepSeek 的工具请求显式关闭思考模式，支持仅含正文的多轮历史", async (t) => {
  const tasks = await tempStore(t);
  const requests: { thinking?: unknown; messages: unknown[] }[] = [];
  const client = new OpenAI({
    apiKey: "test-key",
    baseURL: "https://api.deepseek.com",
    fetch: async (_url, request) => {
      assert.equal(typeof request?.body, "string");
      requests.push(JSON.parse(request!.body as string));
      const message =
        requests.length === 1
          ? {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_list",
                  type: "function",
                  function: { name: "list_tasks", arguments: '{"filter":"all"}' },
                },
              ],
            }
          : { role: "assistant", content: "清单是空的。" };
      return Response.json({ choices: [{ message }] });
    },
  });
  const reply = createAgent({ tasks, getClient: () => client, model: "deepseek-flash" });
  const first = { role: "user", content: "看看待办" } as const;
  const answer = await reply([first]);
  assert.equal(answer, "清单是空的。");
  await reply([
    first,
    { role: "assistant", content: answer },
    { role: "user", content: "那今天的呢？" },
  ]);

  assert.equal(requests.length, 3);
  for (const request of requests) assert.deepEqual(request.thinking, { type: "disabled" });
  assert.deepEqual(requests[2].messages.at(-2), { role: "assistant", content: answer });
});

test("没有配置密钥时直接提示，不抛错", async (t) => {
  const tasks = await tempStore(t);
  const reply = createAgent({
    tasks,
    model: "fake",
    getClient: () => {
      throw new Error("请在 .env 中设置 DEEPSEEK_API_KEY 后重启服务。");
    },
  });
  assert.equal(
    await reply([{ role: "user", content: "你好" }]),
    "请在 .env 中设置 DEEPSEEK_API_KEY 后重启服务。",
  );
});

test("模型中途出错时如实说明已经做了哪些改动", async (t) => {
  const tasks = await tempStore(t);
  const { client } = scriptedClient([
    { tools: [["add_tasks", { tasks: [{ title: "买牛奶" }] }]] },
    new Error("网络中断"),
  ]);
  t.mock.method(console, "error", () => {});
  const answer = await createAgent({ tasks, getClient: () => client, model: "fake" })([
    { role: "user", content: "记一下买牛奶" },
  ]);
  assert.match(answer, /已经完成的改动：新增「买牛奶」/);
});

test("模型一直调用工具时在步数上限处停下", async (t) => {
  const tasks = await tempStore(t);
  const loop: Step = { tools: [["list_tasks", { filter: "all" }]] };
  const { client, requests } = scriptedClient(Array(10).fill(loop));
  const answer = await createAgent({ tasks, getClient: () => client, model: "fake", maxSteps: 3 })([
    { role: "user", content: "看看" },
  ]);
  assert.equal(requests.length, 3);
  assert.match(answer, /没能处理/);
});

test("工具参数错误时返回错误而不是抛出", async (t) => {
  const tasks = await tempStore(t);
  assert.deepEqual(runTool(tasks, "delete_tasks", "{}", today).result, {
    error: "ids 不能为空。",
  });
  assert.deepEqual(runTool(tasks, "delete_tasks", '{"ids":["nope"]}', today).result, {
    error: "找不到这些任务。",
    ids: ["nope"],
  });
  assert.deepEqual(runTool(tasks, "add_tasks", "not json", today).result, {
    error: "参数不是有效的 JSON。",
  });
  const blank = runTool(tasks, "add_tasks", '{"tasks":[{"title":"  "},{"title":"ok"}]}', today);
  assert.equal((blank.result as { results: { ok: boolean }[] }).results[0].ok, false);
  assert.deepEqual(
    tasks.list().map((task) => task.title),
    ["ok"],
  );
});

test("完成有未完成子任务的父任务前必须说明子任务怎么处理", async (t) => {
  const tasks = await tempStore(t);
  const trip = tasks.create("准备出差");
  const ticket = tasks.create("订机票", { parentId: trip.id });
  const hotel = tasks.create("订酒店", { parentId: trip.id });
  tasks.update(hotel.id, { done: true });

  const refused = runTool(tasks, "update_task", JSON.stringify({ id: trip.id, done: true }), today);
  assert.match(JSON.stringify(refused.result), /1 个未完成的子任务/);
  assert.equal(tasks.list()[0].done, false);

  const cascaded = runTool(
    tasks,
    "update_task",
    JSON.stringify({ id: trip.id, done: true, complete_subtasks: true }),
    today,
  );
  assert.deepEqual(
    cascaded.effects.map((effect) => effect.summary),
    ["「准备出差」标为已完成", "「订机票」标为已完成"],
  );
  assert.ok(tasks.list().every((task) => task.done));
  assert.equal(tasks.list().find((task) => task.id === ticket.id)?.done, true);
});

test("删除父任务会连同子任务一起删除；不能把任务挂到自己的子任务下", async (t) => {
  const tasks = await tempStore(t);
  const parent = tasks.create("搬家");
  const child = tasks.create("打包", { parentId: parent.id });
  tasks.create("买菜");

  const cycle = updateTask(tasks, parent.id, { parentId: child.id });
  assert.equal(cycle.ok, false);
  assert.equal(createTask(tasks, { title: "x", parentId: "missing" }).ok, false);

  const guarded = runTool(tasks, "delete_tasks", JSON.stringify({ ids: [parent.id] }), today);
  assert.match(JSON.stringify(guarded.result), /带有子任务/);
  assert.equal(tasks.list().length, 3);

  const removed = runTool(
    tasks,
    "delete_tasks",
    JSON.stringify({ ids: [parent.id], include_subtasks: true }),
    today,
  );
  assert.deepEqual(
    removed.effects.map((effect) => effect.summary),
    ["删除「搬家」", "删除「打包」"],
  );
  assert.deepEqual(
    tasks.list().map((task) => task.title),
    ["买菜"],
  );
});

test("日期、优先级、工作量校验与清除", async (t) => {
  const tasks = await tempStore(t);
  assert.equal(createTask(tasks, { title: "a", due: "2026-02-30" }).ok, false);
  assert.equal(createTask(tasks, { title: "a", priority: "urgent" }).ok, false);
  const created = runTool(
    tasks,
    "add_tasks",
    JSON.stringify({
      tasks: [{ title: "交报告", due: "2026-11-27", priority: "high", effort: "large" }],
    }),
    today,
  );
  const id = (created.result as { results: { task: { id: string } }[] }).results[0].task.id;
  runTool(tasks, "update_task", JSON.stringify({ id, due: "none", priority: "none" }), today);
  assert.deepEqual(tasks.list()[0], { id, title: "交报告", done: false, effort: "large" });
});

test("按到期日筛选，已完成的不算到期", async (t) => {
  const tasks = await tempStore(t);
  tasks.create("逾期", { due: "2026-11-24" });
  tasks.create("今天", { due: today });
  tasks.create("明天", { due: "2026-11-27" });
  tasks.create("无日期");
  const finished = tasks.create("今天但已完成", { due: today });
  tasks.update(finished.id, { done: true });

  const titles = (filter: Parameters<typeof filterTasks>[1]) =>
    filterTasks(tasks.list(), filter, today).map((task) => task.title);
  assert.deepEqual(titles("due_today"), ["今天"]);
  assert.deepEqual(titles("overdue"), ["逾期"]);
  assert.deepEqual(titles("due_by_today"), ["逾期", "今天"]);
  assert.deepEqual(titles("pending"), ["逾期", "今天", "明天", "无日期"]);
});

test("清单排版：待办在前按日期和优先级排序，子任务缩进，已完成在后", async (t) => {
  const tasks = await tempStore(t);
  tasks.create("无日期低优先", { priority: "low" });
  const trip = tasks.create("准备出差", { due: "2026-11-28", priority: "high" });
  tasks.create("订机票", { parentId: trip.id });
  tasks.create("交报告", { due: "2026-11-25" });
  const milk = tasks.create("买牛奶");
  tasks.update(milk.id, { done: true });

  assert.equal(
    formatTaskList(tasks.list(), today),
    [
      "待办（4）",
      "☐ 交报告  · 已逾期 1 天（2026-11-25）",
      "☐ 准备出差  · 后天到期 · 高优先",
      "    ☐ 订机票",
      "☐ 无日期低优先  · 低优先",
      "",
      "已完成（1）",
      "☑ 买牛奶",
    ].join("\n"),
  );
});

test("去掉推理模型写进正文的思考过程", () => {
  assert.equal(stripReasoning("<think>先想想\n再想想</think>\n\n已记下：买牛奶"), "已记下：买牛奶");
  assert.equal(stripReasoning("没闭合的开头</think>好的"), "好的");
  assert.equal(stripReasoning("普通回复"), "普通回复");
});

test("批量删除两条及以上任务时要求 confirmed_batch，且中途失败不会删到一半", async (t) => {
  const tasks = await tempStore(t);
  const a = tasks.create("买牛奶");
  const b = tasks.create("取快递");

  const missingOne = runTool(
    tasks,
    "delete_tasks",
    JSON.stringify({ ids: [a.id, "missing"], confirmed_batch: true }),
    today,
  );
  assert.match(JSON.stringify(missingOne.result), /找不到这些任务/);
  assert.equal(tasks.list().length, 2);

  const unconfirmed = runTool(tasks, "delete_tasks", JSON.stringify({ ids: [a.id, b.id] }), today);
  assert.match(JSON.stringify(unconfirmed.result), /需要先请用户确认/);
  assert.equal(tasks.list().length, 2);

  const confirmed = runTool(
    tasks,
    "delete_tasks",
    JSON.stringify({ ids: [a.id, b.id], confirmed_batch: true }),
    today,
    { askedForConfirmation: true },
  );
  assert.equal(confirmed.effects.length, 2);
  assert.equal(tasks.list().length, 0);
});

test("模型没调工具却声称已改动清单时，自动追问一次让它真正调用工具", async (t) => {
  const tasks = await tempStore(t);
  assert.equal(claimsChange("已记下：买牛奶"), true);
  assert.equal(claimsChange("已经帮你删掉了"), true);
  assert.equal(claimsChange("清单里还没有这件事，需要帮你记上吗？"), false);

  const { client, requests } = scriptedClient([
    { text: "已记下：买牛奶" },
    { tools: [["add_tasks", { tasks: [{ title: "买牛奶" }] }]] },
    { text: "已记下：买牛奶" },
  ]);
  const answer = await createAgent({
    tasks,
    getClient: () => client,
    model: "fake",
    now: fixedNow,
  })([{ role: "user", content: "帮我记一下买牛奶" }]);
  assert.equal(answer, "已记下：买牛奶");
  assert.equal(requests.length, 3);
  assert.deepEqual(
    tasks.list().map((task) => task.title),
    ["买牛奶"],
  );
});

test("如实的回答被检查一次后照常返回，不会反复打回", async (t) => {
  const tasks = await tempStore(t);
  const { client, requests } = scriptedClient([
    { text: "它本来就已经完成了。" },
    { text: "它本来就已经完成了。" },
  ]);
  const answer = await createAgent({ tasks, getClient: () => client, model: "fake" })([
    { role: "user", content: "牛奶买好了" },
  ]);
  assert.equal(answer, "它本来就已经完成了。");
  assert.equal(requests.length, 2);
});

test("父任务已完成而子任务未完成时，子任务仍列在待办里并注明属于谁", async (t) => {
  const tasks = await tempStore(t);
  const lamp = tasks.create("修台灯");
  tasks.create("买灯泡", { parentId: lamp.id });
  tasks.update(lamp.id, { done: true });
  assert.equal(
    formatTaskList(tasks.list(), today),
    ["待办（1）", "☐ 买灯泡（属于「修台灯」）", "", "已完成（1）", "☑ 修台灯"].join("\n"),
  );
});

test("手工改坏的文件里父子成环时，任务不会从清单里消失", async (t) => {
  const tasks = await tempStore(t);
  const a = tasks.create("甲");
  const b = tasks.create("乙", { parentId: a.id });
  tasks.update(a.id, { parentId: b.id });
  const text = formatTaskList(tasks.list(), today);
  assert.match(text, /甲/);
  assert.match(text, /乙/);
});

test("批量删除只有在上一轮请用户确认过之后才放行", async (t) => {
  const tasks = await tempStore(t);
  const a = tasks.create("甲");
  const b = tasks.create("乙");
  const args = JSON.stringify({ ids: [a.id, b.id], confirmed_batch: true });
  const early = runTool(tasks, "delete_tasks", args, today);
  assert.match(JSON.stringify(early.result), /需要先请用户确认/);
  assert.equal(tasks.list().length, 2);
  runTool(tasks, "delete_tasks", args, today, { askedForConfirmation: true });
  assert.equal(tasks.list().length, 0);
});

test("清单排版里的「已完成」不算声称改动", () => {
  assert.equal(claimsChange("已完成（1）\n☑ 买牛奶"), false);
  assert.equal(claimsChange("已完成：买牛奶。"), true);
});

test("用户让小明执行待办内容时，这一轮不改动清单", async (t) => {
  const tasks = await tempStore(t);
  const milk = tasks.create("买牛奶");
  const outcome = runTool(
    tasks,
    "update_task",
    JSON.stringify({ id: milk.id, done: true }),
    today,
    {
      userText: "帮我把刚记的那条待办里的事执行一下",
    },
  );
  assert.match(JSON.stringify(outcome.result), /不要改动清单/);
  assert.equal(tasks.list()[0].done, false);
  const added = runTool(
    tasks,
    "add_tasks",
    JSON.stringify({ tasks: [{ title: "执行项目计划" }] }),
    today,
    {
      userText: "帮我记一条待办：执行项目计划",
    },
  );
  assert.equal((added.result as { results: { ok: boolean }[] }).results[0].ok, true);
});

test("只完成父任务、留着子任务，必须是用户自己说的", async (t) => {
  const tasks = await tempStore(t);
  const trip = tasks.create("准备出差");
  tasks.create("订酒店", { parentId: trip.id });
  const args = JSON.stringify({ id: trip.id, done: true, complete_subtasks: false });

  const guessed = runTool(tasks, "update_task", args, today, { userText: "出差准备完了" });
  assert.match(JSON.stringify(guessed.result), /未完成的子任务/);
  assert.equal(tasks.list()[0].done, false);

  runTool(tasks, "update_task", args, today, { userText: "先把出差标完成，子任务别动" });
  assert.deepEqual(
    tasks.list().map((task) => task.done),
    [true, false],
  );
});

test("用户没说改名时，不能把已有任务改成别的标题", async (t) => {
  const tasks = await tempStore(t);
  const quiz = tasks.create("刷题");
  const args = JSON.stringify({ id: quiz.id, title: "学民法" });
  const refused = runTool(tasks, "update_task", args, today, { userText: "还没学完民法" });
  assert.match(JSON.stringify(refused.result), /没有要求改名/);
  assert.equal(tasks.list()[0].title, "刷题");
  runTool(tasks, "update_task", args, today, { userText: "把刷题改成学民法" });
  assert.equal(tasks.list()[0].title, "学民法");
});
