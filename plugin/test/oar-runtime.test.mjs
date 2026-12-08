// Owner 2026-11-25: outside agents beyond Claude Code and Codex, through oar (@botiverse/oar). The runner here is oar's
// own scripted runtime: a real oar Session (records, events, controls) with no binary, login or model, which reaches
// the project tools over the same served MCP endpoint a real Kimi Code or OpenCode would.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntimeRegistry, promptAndWait, serveMcpTools } from '@botiverse/oar'
import { scriptedRuntime } from '@botiverse/oar/testing'
import { ProjectStore, workerKey } from '../lib/store.js'
import { Driver } from '../lib/driver.js'
import { Actions } from '../lib/actions.js'
import { createTools } from '../lib/tools.js'
import { ExternalRuntime, OAR_PROVIDERS, RUNTIME_LABELS, runnerEnvOverlay, jsonSchema } from '../lib/external-runtime.js'

/** Call one served project tool the way an MCP client does: initialize, then tools/call in that MCP session. */
async function callServed(server, name, args) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...server.headers }
  const init = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'scripted', version: '1' } } }) })
  const session = init.headers.get('mcp-session-id')
  await init.text()
  const res = await fetch(server.url, { method: 'POST', headers: { ...headers, ...(session ? { 'mcp-session-id': session } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }) })
  const body = await res.json()
  return body.result
}

/** Talk to a tool server given as a command, the way an agent's CLI does: start it, send one request per line. */
function stdioClient(server) {
  const child = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'inherit'] })
  const waiting = new Map()
  createInterface({ input: child.stdout }).on('line', line => { const message = JSON.parse(line);waiting.get(message.id)?.(message);waiting.delete(message.id) })
  let next = 0
  return {
    request(method, params) {
      const id = ++next
      return new Promise(resolve => { waiting.set(id, resolve);child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
    },
    close() { child.kill() },
  }
}

function setup(t, turn, id = 'kimi', options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mira-oar-'))
  const store = new ProjectStore(join(root, 'data'), { warn() {} });store.load()
  const ctx = { logger: { warn() {} }, agents: { withoutInitiator: fn => fn(), get: () => undefined }, sessions: { flush: async () => {} }, get: () => undefined }
  const driver = new Driver(ctx, store, content => ({ content }))
  driver.schedule = () => {}
  const actions = new Actions(store, driver)
  const tools = createTools({ defineTool: definition => definition, store, driver, actions })
  const opened = []
  const kimi = scriptedRuntime({ id, turn: async turnCtx => { opened.push(turnCtx.options);await turn(turnCtx) } })
  const oar = { defaultRuntimes: createRuntimeRegistry([kimi]), promptAndWait, serveMcpTools }
  const external = new ExternalRuntime(ctx, store, driver, actions, tools, { root: join(root, 'runtime'), timeoutMs: 20_000, loadOar: async () => oar, ...options })
  driver.external = external
  t.after(async () => { await external.stop();rmSync(root, { recursive: true, force: true }) })
  mkdirSync(join(root, 'work'))
  const { projectId } = actions.createProject({ name: 'oar 试跑', cwd: join(root, 'work') })
  const project = store.get(projectId)
  const threadId = actions.openThread(project, { title: '写一页说明', brief: '写一页说明' }).threadId
  return { store, actions, external, project, threadId, key: workerKey(threadId), opened, oar }
}

test('oar runners are offered only when this machine has them, beside Claude Code and Codex', async t => {
  const f = setup(t, async () => {})
  assert.deepEqual(OAR_PROVIDERS.filter(id => !RUNTIME_LABELS[id]), [], 'every oar runner has a name the owner reads')
  f.external.available()
  await f.external.refreshOar()
  const offered = f.external.available()
  assert.equal(offered.kimi, true, 'the scripted kimi answers available')
  assert.equal(offered.opencode, false, 'a runner oar does not find is not offered')
  assert.ok('claude' in offered && 'codex' in offered)
})

test('a task run by an oar runner uses the project tools, answers the owner, and is resumed next turn', async t => {
  const f = setup(t, async turn => {
    const server = turn.options.mcpServers[0]
    await turn.tool('mira-project__update_card', '{}', () => callServed(server, 'update_card', { state: 'working', summary: '在写', checklist: [{ text: '说明写好', done: false }] }))
    const posted = await callServed(server, 'post_message', { text: '说明写好了，一页，讲清了三件事。' })
    assert.match(posted.content[0].text, /已发送/)
    turn.say('完成。')
  })
  await f.external.refreshOar()
  f.actions.setTaskRunner({ projectId: f.project.id, threadId: f.threadId, provider: 'kimi' })
  const first = await f.external.run({ project: f.project, key: f.key, unread: [], reason: 'spawn', addressed: false })
  assert.equal(first.binding.runtime, 'kimi')
  const thread = f.store.get(f.project.id).threads.get(f.threadId)
  assert.equal(thread.state, 'working')
  assert.match(f.store.get(f.project.id).events.findLast(e => e.type === 'message.posted' && e.threadId === f.threadId).text, /说明写好了/)
  // The runner's session id is kept, so the next turn resumes the same conversation; no terminal command for oar runners.
  const noted = f.store.get(f.project.id).events.findLast(e => e.type === 'runtime.session' && e.key === f.key)
  assert.ok(noted?.externalSessionId)
  assert.equal(noted.takeoverCommand, null)
  assert.ok(f.opened[0].env && f.opened[0].cwd, 'the session opens in the task folder with the filtered environment')
  assert.match(f.store.get(f.project.id).events.findLast(e => e.type === 'runtime.event' && e.kind === 'result').text, /完成/)
})

// Owner 2026-12-01: Antigravity as an executor. It attaches no tool server whose entry carries credentials, so it is
// handed the socket bridge: a command and a path, nothing else. The bridge is driven here as its CLI would drive it.
test('Antigravity reaches the project tools through an entry that carries no credentials', async t => {
  const f = setup(t, async turn => {
    const server = turn.options.mcpServers[0]
    assert.deepEqual(Object.keys(server).sort(), ['args', 'command', 'name'], 'no env, no headers, no address: only a command and its arguments')
    assert.equal(server.name, 'mira-project')
    const client = stdioClient(server)
    try {
      const init = await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'scripted', version: '1' } })
      assert.equal(init.result.serverInfo.name, 'mira-project')
      const listed = await client.request('tools/list', {})
      assert.ok(listed.result.tools.some(tool => tool.name === 'post_message') && listed.result.tools.some(tool => tool.name === 'update_card'))
      await turn.tool('mira-project__post_message', '{}', async () => {
        const posted = await client.request('tools/call', { name: 'post_message', arguments: { text: '说明写好了，走的是不带凭证的那座桥。' } })
        assert.match(posted.result.content[0].text, /已发送/)
        return posted.result
      })
    } finally { client.close() }
    turn.say('完成。')
  }, 'antigravity')
  assert.equal(RUNTIME_LABELS.antigravity, 'Antigravity')
  await f.external.refreshOar()
  assert.equal(f.external.available().antigravity, true)
  f.actions.setTaskRunner({ projectId: f.project.id, threadId: f.threadId, provider: 'antigravity' })
  const ran = await f.external.run({ project: f.project, key: f.key, unread: [], reason: 'spawn', addressed: false })
  assert.equal(ran.binding.runtime, 'antigravity')
  assert.match(f.store.get(f.project.id).events.findLast(e => e.type === 'message.posted' && e.threadId === f.threadId).text, /不带凭证的那座桥/)
  assert.ok(f.store.get(f.project.id).events.findLast(e => e.type === 'runtime.session' && e.key === f.key)?.externalSessionId, 'its session is kept for the next turn')
})

// Owner 2026-12-01: Antigravity's own settings file does not reach its executor mode, where every session starts on its
// default model; the model is the caller's to give when the session opens. So DSH can give each oar runner one.
test('a configured model is given to the oar runner when its session opens, and nothing when none is configured', async t => {
  const f = setup(t, async turn => { turn.say('完成。') }, 'antigravity', { models: { antigravity: 'gemini-4-neon-medium' } })
  await f.external.refreshOar()
  f.actions.setTaskRunner({ projectId: f.project.id, threadId: f.threadId, provider: 'antigravity' })
  await f.external.run({ project: f.project, key: f.key, unread: [], reason: 'spawn', addressed: false })
  assert.equal(f.opened[0].model, 'gemini-4-neon-medium')
  const g = setup(t, async turn => { turn.say('完成。') })
  await g.external.refreshOar()
  g.actions.setTaskRunner({ projectId: g.project.id, threadId: g.threadId, provider: 'kimi' })
  await g.external.run({ project: g.project, key: g.key, unread: [], reason: 'spawn', addressed: false })
  assert.equal('model' in g.opened[0], false, 'no model is sent unless one is configured')
})

// Owner 2026-12-01: the quotas he gives carry several models; each task may pick one for its outside runner.
test("a task's own model pick for its outside runner beats the configured one, is kept per runner, and only menu models are taken", async t => {
  const f = setup(t, async turn => { turn.say('完成。') }, 'antigravity', {
    models: { antigravity: 'gemini-4-neon-medium' },
    modelChoices: { antigravity: [{ id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' }, 'gemini-3.8-flash-medium'] },
  })
  await f.external.refreshOar()
  assert.deepEqual(f.external.modelMenus(), { antigravity: { default: 'gemini-4-neon-medium', choices: [{ id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' }, { id: 'gemini-3.8-flash-medium', name: 'gemini-3.8-flash-medium' }] } })
  f.actions.setTaskRunner({ projectId: f.project.id, threadId: f.threadId, provider: 'antigravity' })
  assert.throws(() => f.actions.setTaskRunnerModel({ projectId: f.project.id, threadId: f.threadId, runner: 'antigravity', model: 'gpt-x' }), /没有这个模型/)
  assert.throws(() => f.actions.setTaskRunnerModel({ projectId: f.project.id, threadId: f.threadId, runner: 'dsh', model: 'x' }), /外部执行者/)
  f.actions.setTaskRunnerModel({ projectId: f.project.id, threadId: f.threadId, runner: 'antigravity', model: 'gemini-3.8-flash-medium' })
  assert.deepEqual(f.store.get(f.project.id).threads.get(f.threadId).runnerModels, { antigravity: 'gemini-3.8-flash-medium' })
  await f.external.run({ project: f.project, key: f.key, unread: [], reason: 'spawn', addressed: false })
  assert.equal(f.opened[0].model, 'gemini-3.8-flash-medium', "the task's pick")
  assert.equal(f.actions.setTaskRunnerModel({ projectId: f.project.id, threadId: f.threadId, runner: 'antigravity', model: 'gemini-3.8-flash-medium' }).unchanged, true)
  f.actions.setTaskRunnerModel({ projectId: f.project.id, threadId: f.threadId, runner: 'antigravity', model: 'default' })
  assert.deepEqual(f.store.get(f.project.id).threads.get(f.threadId).runnerModels, {})
  await f.external.run({ project: f.project, key: f.key, unread: [], reason: 'message', addressed: false })
  assert.equal(f.opened[1].model, 'gemini-4-neon-medium', 'back to the configured one')
  // The pick survives a reload of the log.
  f.actions.setTaskRunnerModel({ projectId: f.project.id, threadId: f.threadId, runner: 'antigravity', model: 'gemini-3.8-flash-medium' })
  const again = new ProjectStore(f.store.root, { warn() {} }); again.load()
  assert.deepEqual(again.get(f.project.id).threads.get(f.threadId).runnerModels, { antigravity: 'gemini-3.8-flash-medium' })
})

test('a failed oar turn says what failed; a sign-in failure says how to get out of it', async t => {
  const f = setup(t, async () => { throw new Error('Authentication required: unauthorized') })
  await f.external.refreshOar()
  f.actions.setTaskRunner({ projectId: f.project.id, threadId: f.threadId, provider: 'kimi' })
  await assert.rejects(f.external.run({ project: f.project, key: f.key, unread: [], reason: 'spawn', addressed: false }), /Kimi Code 没登录或登录已过期/)
})

test('the environment an oar runner gets removes every name the legacy runners would not get', () => {
  const overlay = runnerEnvOverlay({ PATH: '/bin', HOME: '/h', DEEPSEEK_API_KEY: 'x', LLM_API_KEY: 'y', KIMI_MODEL_NAME: 'm', MIRA_ANTHROPIC_KEY: 'z' })
  assert.deepEqual(overlay, { DEEPSEEK_API_KEY: null, LLM_API_KEY: null, MIRA_ANTHROPIC_KEY: null })
})

test('without oar installed only Claude Code and Codex are offered, and nothing throws', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mira-oar-none-'));t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new ProjectStore(join(root, 'data'), { warn() {} });store.load()
  const ctx = { logger: { warn() {} }, agents: { withoutInitiator: fn => fn(), get: () => undefined }, sessions: { flush: async () => {} }, get: () => undefined }
  const driver = new Driver(ctx, store, content => ({ content }))
  const external = new ExternalRuntime(ctx, store, driver, new Actions(store, driver), [], { root, loadOar: async () => { throw new Error('Cannot find package @botiverse/oar') } })
  await external.refreshOar()
  assert.ok(OAR_PROVIDERS.every(id => external.available()[id] === false))
})

test('a tool schema DSH already made is passed on as it is, never wrapped a second time', () => {
  // What DSH's defineTool leaves in definition.parameters (parameterSchemaSpecToJsonSchema).
  const made = { type: 'object', properties: { limit: { type: 'integer' }, peek: { type: 'boolean' } }, required: [] }
  const schema = jsonSchema(made)
  assert.equal(schema.properties.type, undefined, 'no property called "type" appears')
  assert.deepEqual(Object.keys(schema.properties), ['limit', 'peek'])
  assert.equal(schema.additionalProperties, false)
  // The bare spec form still converts.
  const spec = jsonSchema({ text: { type: 'string', required: true } })
  assert.deepEqual(spec.required, ['text'])
  assert.equal(spec.properties.text.type, 'string')
})
