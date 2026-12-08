import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { viewMark } from "../lib/http.js"

test("a view keeps its mark when only the revision number moves, and changes it when anything else does", () => {
  const a = { rev: 1, threads: [{ id: "t1", title: "写简介" }] }
  assert.equal(viewMark(a), viewMark({ ...a, rev: 9 }))
  assert.notEqual(viewMark(a), viewMark({ ...a, threads: [{ id: "t1", title: "写简介 2" }] }))
  assert.equal(viewMark(a).length, 22)
})

// The page side: what it sends and what it keeps, against a fake server that answers like ours.
function page(serverView) {
  const sent = []
  let client
  const fetch = async (url, init) => {
    const have = init.headers["x-mp-have"]
    sent.push(have ?? null)
    const value = serverView(), mark = viewMark(value)
    const body = have === mark ? { same: true, rev: value.rev, now: value.now, retentionNow: value.retention?.now } : value
    return { ok: true, status: 200, headers: { get: k => k === "x-mp-mark" ? mark : null }, json: async () => body }
  }
  runInNewContext(readFileSync(new URL("../lib/client.js", import.meta.url), "utf8"), {
    fetch, window: { __ModuleLoader__: { load(definition) { client = definition.factory(() => ({})) } } },
  })
  return { client, sent }
}

test("the page asks with the mark it holds, and an unchanged view comes back as a few bytes", async () => {
  let value = { rev: 1, items: ["a"] }
  const { client, sent } = page(() => value)
  const first = await client.readView("/v")
  assert.deepEqual(JSON.parse(JSON.stringify(first)), value)
  client.rememberSnapshot("/v", { ...first, loaded: true })
  value = { rev: 2, items: ["a"] }
  assert.deepEqual(JSON.parse(JSON.stringify(await client.readView("/v"))), { same: true, rev: 2 })
  value = { rev: 3, items: ["a", "b"] }
  assert.deepEqual(JSON.parse(JSON.stringify(await client.readView("/v"))), value)
  assert.equal(sent[0], null, "nothing held yet, so nothing claimed")
  assert.ok(sent[1] && sent[1] === sent[2], "later reads claim the held view")
})

test("a page that holds nothing for a view never claims it, even after reading it once", async () => {
  const { client, sent } = page(() => ({ rev: 1, x: 1 }))
  await client.readView("/w"); await client.readView("/w")
  assert.deepEqual(sent, [null, null])
})

test("the server clock alone does not count as a change, and the held view takes the new clock", async () => {
  const a = { rev: 1, now: 100, retention: { now: 100, policy: { rawDays: 7 } }, items: [1] }
  assert.equal(viewMark(a), viewMark({ ...a, rev: 2, now: 200, retention: { now: 200, policy: { rawDays: 7 } } }))
  assert.notEqual(viewMark(a), viewMark({ ...a, retention: { now: 100, policy: { rawDays: 30 } } }))
  let value = a
  const { client } = page(() => value)
  const held = await client.readView("/c")
  client.rememberSnapshot("/c", { ...held, loaded: true })
  value = { ...a, rev: 5, now: 900, retention: { ...a.retention, now: 900 } }
  const same = await client.readView("/c")
  assert.equal(same.same, true)
  const next = JSON.parse(JSON.stringify(client.heldView({ ...held, loaded: true }, same)))
  assert.deepEqual(next, { ...value, loaded: true, error: null })
})
