import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"

let client
runInNewContext(readFileSync(new URL("../lib/client.js", import.meta.url), "utf8"), {
  window: { __ModuleLoader__: { load(definition) { client = definition.factory(() => ({})) } } },
})
const plain = x => JSON.parse(JSON.stringify(x))

test("tasks group by what they need, yours first, and empty groups are left out", () => {
  const threads = [
    { id: "a", state: "working" }, { id: "b", state: "review_ready" }, { id: "c", state: "blocked" },
    { id: "d", state: "done", resolved: true }, { id: "e", state: "failed" }, { id: "f", state: "blocked", resolved: true },
  ]
  assert.deepEqual(plain(client.taskGroups(threads)).map(g => [g.label, g.items.map(t => t.id)]),
    [["等你处理", ["c", "e"]], ["进行中", ["a"]], ["待验收", ["b"]], ["已完成", ["d"]]])
  assert.deepEqual(plain(client.taskGroups([{ id: "x", state: "working" }])).map(g => g.label), ["进行中"])
  assert.equal(client.taskGroups(undefined).length, 0)
})

test("a task shows how far its 怎么算完成 list has come, until it is done", () => {
  const checklist = [{ done: true }, { done: false }, { done: true }]
  assert.equal(client.taskProgress({ state: "working", checklist }), "2/3")
  assert.equal(client.taskProgress({ state: "done", checklist }), "")
  assert.equal(client.taskProgress({ state: "working" }), "")
  assert.equal(client.taskProgress({ state: "review_ready", checklist: [{ done: true }, { done: true }] }), "", "all checked says nothing")
  assert.equal(client.taskProgress({ state: "blocked", checks: [1, 4] }), "1/4", "the sidebar carries only the counts")
  assert.equal(client.taskProgress({ state: "blocked", checks: [4, 4] }), "")
})

test("a task pins what it waits on now and who moves next; nothing once it is done", () => {
  const project = { decisions: { d1: { threadId: "t", chosen: null }, d2: { threadId: "t", chosen: 0 }, d3: { threadId: "x", chosen: null } } }
  const blocked = { id: "t", state: "blocked", assigneeName: "执行者", experience: { reason: "等你拍板", summary: { progress: "9 条拍板已发出", next: "打完团等多久再开口" } } }
  assert.deepEqual(plain(client.taskStatusLine(project, blocked)), { head: "等你拍板", now: "9 条拍板已发出", then: "下一步 · 你", next: "回答下面 1 个问题", progress: "" })
  const review = { id: "r", state: "review_ready", experience: { summary: { progress: "文件已下好" } } }
  assert.deepEqual(plain(client.taskStatusLine(project, review)), { head: "待验收", now: "文件已下好", then: "下一步 · 你", next: "查看交付并验收", progress: "" })
  const working = { id: "w", state: "working", assigneeName: "工程师", checklist: [{ done: true }, { done: false }], experience: { execution: { active: true, label: "正在跑测试" }, summary: { progress: "旧的", next: "交付" } } }
  assert.deepEqual(plain(client.taskStatusLine(project, working)), { head: "进行中", now: "正在跑测试", then: "下一步 · 工程师", next: "交付", progress: "1/2" })
  // Waiting on a reply with no question card: the summary's next step is the executor's, after that reply.
  const reply = { id: "q", state: "blocked", assigneeName: "执行者", experience: { reason: "等待补充", summary: { progress: "要再点一次允许", next: "写清从哪启动" } } }
  assert.deepEqual(plain(client.taskStatusLine(project, reply)), { head: "等待补充", now: "要再点一次允许", then: "你回复后 · 执行者", next: "写清从哪启动", progress: "" })
  assert.equal(client.taskStatusLine(project, { id: "d", state: "done" }), null)
  assert.equal(client.taskStatusLine(project, { id: "a", state: "review_ready", resolved: true }), null)
  assert.equal(client.taskStatusLine(project, null), null)
})

test("a task row says where the task stands now, in one line, until it is done", () => {
  assert.equal(client.taskNow({ state: "blocked", experience: { summary: { progress: "要再点一次允许\n第二行" } } }), "要再点一次允许")
  assert.equal(client.taskNow({ state: "working", experience: { execution: { active: true, label: "正在跑测试" }, summary: { progress: "旧的" } } }), "正在跑测试")
  assert.equal(client.taskNow({ state: "done", experience: { summary: { progress: "x" } } }), "")
  assert.equal(client.taskNow({ state: "review_ready", resolved: true, experience: { summary: { progress: "x" } } }), "")
  assert.equal(client.taskNow({ state: "working" }), "")
})
