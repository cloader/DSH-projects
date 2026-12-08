/**
 * v4 (2026-12-02): tasks that run on the owner's own computers. The hub's side (computers.js, the device entrance, the
 * executor) and the program on a computer (plugin/computer) are joined here over real HTTP on loopback.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import * as zlib from 'node:zlib'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { ProjectStore, workerKey } from '../lib/store.js'
import { Driver } from '../lib/driver.js'
import { renderItem } from '../lib/protocol.js'
import { Actions } from '../lib/actions.js'
import { createTools } from '../lib/tools.js'
import { createHubTools } from '../lib/hub-tools.js'
import { ExternalRuntime, runnerSlot } from '../lib/external-runtime.js'
import { Computers, cleanInfo, placeOf } from '../lib/computers.js'
import { ComputerProgram } from '../lib/computer-program.js'
import { hereNote, computerNote } from '../lib/computer-tools.js'
import { computerLook } from '../lib/computer-look.js'
import { DeviceGateway } from '../lib/device-gateway.js'
import { FileBlobs, ProjectFiles } from '../lib/files.js'
import { ensureHub } from '../lib/hub.js'
import { Link } from '../computer/link.mjs'
import { Net } from '../computer/net.mjs'
import { Settings } from '../computer/settings.mjs'
import { Hands, HandsProcess, sandboxed } from '../computer/hands.mjs'
import { canUnpack, chats } from '../computer/chats.mjs'
import { inParts } from '../computer/look.mjs'
import { offLimits } from '../computer/limits.mjs'
import { baseFor, folderNameOf, holdsKeys, inside, within } from '../computer/paths.mjs'
import { codexProfile, command, reader, runTurn, stopLeftovers } from '../computer/runners.mjs'
import { launch, keyCombo, ps, renewProgram } from '../computer/system.mjs'

const MAC = process.platform === 'darwin'
const until = async (check, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = await check(); if (v) return v; if (Date.now() > end) throw new Error('waited too long'); await new Promise(r => setTimeout(r, 15)) } }

/** The hub's side with one project and its entrance, and a way to add computers to it. */
async function world(t, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dshc-')))
  const logger = { warn() {}, info() {} }
  const store = new ProjectStore(join(root, 'data'), logger), hubStore = new ProjectStore(join(root, 'data', '_hub'), logger)
  store.load(); hubStore.load(); ensureHub(hubStore)
  const ctx = { logger, agents: { withoutInitiator: fn => fn(), get: () => undefined }, sessions: { flush: async () => {} }, get: () => undefined }
  const driver = new Driver(ctx, store, content => ({ content }), { handoffMs: 30 })
  const blobs = new FileBlobs(join(root, 'blobs'))
  const files = new ProjectFiles(store, driver, { blobs, workspace: () => root })
  const actions = new Actions(store, driver, { files })
  const computers = new Computers({ hubStore, holdMs: options.holdMs ?? 300, graceMs: options.graceMs ?? 200, lostMs: options.lostMs ?? 60_000, sweepMs: 50, ...(options.now ? { now: options.now } : {}) })
  computers.program = new ComputerProgram({})
  computers.noteText = (project, key) => computerNote(computers, project, key)
  computers.looker = computerLook({ computers, store, files, hubStore })
  computers.onReady = id => driver.computerReady(id)
  driver.computers = computers
  const tools = createTools({ defineTool: d => d, store, driver, actions, files, computers })
  const external = new ExternalRuntime(ctx, store, driver, actions, tools, { loadOar: async () => null, root: join(root, 'runtime'), computers, files, timeoutMs: 20_000, inactivityMs: 10_000 })
  driver.external = external
  const gateway = new DeviceGateway({ computers, program: computers.program, devices: [], logger })
  const port = await gateway.listen(0)
  const links = []
  t.after(async () => {
    for (const link of links) link.stop()
    driver.stop(); await external.stop(); computers.stop(); gateway.server.closeAllConnections?.(); await gateway.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { projectId } = actions.createProject({ name: '电脑项目' })
  const base = `http://127.0.0.1:${port}`
  /** Pair a computer the way its installer does, and (unless told not to) start its link. */
  const add = async ({ name = '我的 Mac', platform = 'darwin', start = true, turn, agents = { codex: { version: '0.1', limited: true, models: ['m-one', 'm-two'] } }, dialogs, hands } = {}) => {
    const home = join(root, 'home-' + name.replace(/\W/g, '') + links.length), settings = new Settings(home)
    const paired = await new Net({ base }).post('/api/desktop/computer/pair', { code: computers.createPairing().code, name, platform }, { auth: false })
    settings.save({ base, computerId: paired.computerId, name: paired.name, workspace: join(home, 'work') }); settings.setKey(paired.key)
    const make = () => { const link = new Link(settings, { version: 'v-test', detectAgents: async () => agents, ...(turn ? { turn } : {}), ...(dialogs ? { dialogs } : {}), ...(hands ? { hands: hands(settings) } : {}) }); links.push(link); return link }
    const link = make()
    if (start) { void link.start(); await until(() => computers.connected(paired.computerId)) }
    return { id: paired.computerId, key: paired.key, settings, link, home, again: () => { const next = make(); void next.start(); return next } }
  }
  const task = (title = '任务', extra = {}) => {
    const { threadId } = actions.openThread(store.get(projectId), { title, brief: '做一件事', ...extra })
    driver.slots.get(`${projectId}|${workerKey(threadId)}`) && clearTimeout(driver.slots.get(`${projectId}|${workerKey(threadId)}`).timer)
    return { threadId, key: workerKey(threadId), thread: () => store.get(projectId).threads.get(threadId) }
  }
  return { root, store, hubStore, driver, actions, files, blobs, computers, external, gateway, tools, projectId, base, port, add, task, project: () => store.get(projectId) }
}

/** Speaks to the tool server (tools.mjs) the way an agent does. */
function toolClient(pipe, token) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../computer/tools.mjs', import.meta.url)), pipe, token], { stdio: ['pipe', 'pipe', 'pipe'] })
  const waiting = new Map(); let id = 0
  createInterface({ input: child.stdout }).on('line', line => { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id) })
  const rpc = (method, params) => new Promise(done => { waiting.set(++id, done); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  return { rpc, call: async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); return { error: r.result.isError === true, text: r.result.content[0].text } }, end: () => { child.stdin.end(); child.kill() } }
}

/** A stand-in for the agent on the computer: it does what `script` says, with the project tools at hand. */
const agent = script => ({ prompt, cwd, pipe, token, report, resume, model, runtime }) => {
  let stopped = null
  const stop = new Promise(done => { stopped = done })
  const done = (async () => {
    const tools = toolClient(pipe, token)
    try {
      await tools.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} })
      report({ t: 'session', id: resume ?? 'native-1' }); report({ t: 'started' })
      const result = await Promise.race([script({ prompt, cwd, tools, report, resume, model, runtime, stop }), stop.then(why => ({ ok: false, error: why, started: true }))])
      return result ?? { ok: true, output: '最终回答' }
    } finally { tools.end() }
  })()
  return { done, stop: why => stopped(why) }
}

test('a computer is paired with a code that works once; only a digest of its key is kept, and removing it ends the key', async t => {
  let now = Date.now()
  const w = await world(t, { now: () => now })
  const { code } = w.computers.createPairing()
  assert.match(code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/)
  assert.throws(() => w.computers.pair({ code: 'AAAA-AAAA', platform: 'darwin' }), /代码不对/)
  const one = w.computers.pair({ code: code.toLowerCase(), name: ' 我的\nMac ', platform: 'darwin' })
  assert.equal(one.name, '我的 Mac')
  assert.throws(() => w.computers.pair({ code, platform: 'darwin' }), /用过了/)
  const late = w.computers.createPairing().code
  now += 16 * 60_000
  assert.throws(() => w.computers.pair({ code: late, platform: 'win32' }), /过期/)
  const two = w.computers.pair({ code: w.computers.createPairing().code, name: '我的 Mac', platform: 'win32' })
  assert.equal(two.name, '我的 Mac 2', 'a name already taken gets a number')
  const log = readFileSync(join(w.root, 'data', '_hub', 'hub', 'events.jsonl'), 'utf8')
  assert.equal(log.includes(one.key), false)
  assert.equal(w.computers.authenticate('Bearer ' + one.key).id, one.computerId)
  assert.equal(w.computers.authenticate('Bearer ' + one.key + 'x'), null)
  assert.equal(w.computers.authenticate(undefined), null)
  w.computers.remove({ computerId: one.computerId })
  assert.equal(w.computers.authenticate('Bearer ' + one.key), null)
  // The same from the log after a restart.
  const again = new Computers({ hubStore: w.hubStore })
  t.after(() => again.stop())
  assert.deepEqual([...again.records.keys()], [two.computerId])
  assert.equal(again.authenticate('Bearer ' + two.key).id, two.computerId)
})

test('too many wrong codes close the door until the owner makes a new one', async t => {
  const w = await world(t), { code } = w.computers.createPairing()
  for (let i = 0; i < 10; i++) assert.throws(() => w.computers.pair({ code: 'WRNG-WRNG' }), /代码不对/)
  assert.throws(() => w.computers.pair({ code }), /试错太多次/)
  assert.ok(w.computers.pair({ code: w.computers.createPairing().code, platform: 'linux' }).key)
})

test('a computer asks to be let in; nothing is given before the owner\'s yes, and then only once, to the one that asked', async t => {
  let now = Date.now()
  const w = await world(t, { now: () => now }), post = (op, body) => new Net({ base: w.base }).post(`/api/desktop/computer/${op}`, body, { auth: false })
  const one = await post('join', { name: '新\n电脑', platform: 'win32', system: 'Windows 11' })
  assert.match(one.digits, /^\d{4}$/)
  assert.deepEqual(w.computers.joinsView().map(j => [j.name, j.kind, j.system, j.digits]), [['新 电脑', 'Windows', 'Windows 11', one.digits]])
  assert.deepEqual(await post('joined', one), { state: 'waiting' })
  assert.deepEqual(await post('joined', { joinId: one.joinId, secret: 'x'.repeat(32) }), { state: 'gone' }, 'without its secret it is nobody')
  assert.equal(w.computers.any(), false)
  w.computers.answerJoin({ joinId: one.joinId, yes: true })
  assert.deepEqual(await post('joined', { joinId: one.joinId, secret: 'wrong' }), { state: 'gone' })
  const got = await post('joined', one)
  assert.equal(got.state, 'in'); assert.equal(w.computers.authenticate('Bearer ' + got.key).name, '新 电脑')
  assert.deepEqual(await post('joined', one), { state: 'gone' }, 'the key is handed over once')
  assert.throws(() => w.computers.answerJoin({ joinId: one.joinId, yes: true }), /不在等了/)
  const seeing = await post('join', { name: '能看的', platform: 'darwin' })
  w.computers.answerJoin({ joinId: seeing.joinId, yes: true, look: true })
  const eyes = await post('joined', seeing)
  assert.deepEqual([w.computers.get(eyes.computerId).look, w.computers.get(got.computerId).look], [true, false], 'looking is its own choice')
  w.computers.remove({ computerId: eyes.computerId })
  const no = await post('join', { name: '陌生', platform: 'linux' })
  w.computers.answerJoin({ joinId: no.joinId, yes: false })
  assert.deepEqual(await post('joined', no), { state: 'refused' })
  const late = await post('join', { name: '晚了', platform: 'darwin' })
  now += 16 * 60_000
  assert.throws(() => w.computers.answerJoin({ joinId: late.joinId, yes: true }), /不在等了/)
  assert.deepEqual(await post('joined', late), { state: 'gone' })
  // Anyone can ask, so only a few wait at a time, and only so many an hour.
  for (let i = 0; i < 3; i++) await post('join', { name: 'x' + i })
  await assert.rejects(post('join', { name: 'x4' }), /太多了/)
  for (let i = 0; i < 40; i++) { now += 16 * 60_000 / 16; try { await post('join', { name: 'y' + i }) } catch { /* full */ } }
  assert.ok(w.computers.joinTimes.length <= 20)
  await assert.rejects(post('join', { name: 'z'.repeat(20_000) }), error => error.status === 413)
  assert.equal(w.computers.view().length, 1)
})

test('installed without a code, the program waits by itself and goes online when the owner says yes', { skip: process.platform === 'win32' }, async t => {
  const w = await world(t), home = join(w.root, 'joining'), main = fileURLToPath(new URL('../computer/main.mjs', import.meta.url))
  const env = { ...process.env, DSH_COMPUTER_HOME: home, DSH_NAME: '新来的', DSH_CODE: '' }, run = args => new Promise(done => { const c = spawn(process.execPath, [main, ...args], { env }); let out = ''; c.stdout.on('data', d => { out += d }); c.stderr.on('data', d => { out += d }); c.on('close', code => done({ code, out })) })
  const said = await run(['install', '--base', w.base, '--no-start'])
  assert.equal(said.code, 0, said.out)
  const [join1] = w.computers.joinsView()
  assert.match(said.out, new RegExp(`找到「新来的」，核对四个数字  ${join1.digits}`))
  assert.equal(statSync(join(home, 'join.json')).mode & 0o077, 0)
  assert.match((await run(['status'])).out, new RegExp(`还差一步.*${join1.digits}`))
  const child = spawn(process.execPath, [main, 'run'], { env, stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await new Promise(r => setTimeout(r, 500))
  assert.equal(w.computers.any(), false)
  w.computers.answerJoin({ joinId: join1.id, yes: true })
  await until(() => w.computers.view()[0]?.online, 15_000)
  assert.equal(w.computers.view()[0].name, '新来的')
  assert.equal(existsSync(join(home, 'join.json')), false)
  assert.match((await run(['status'])).out, /名字：新来的\n状态：在线/)
  assert.equal(readFileSync(join(home, 'settings.json'), 'utf8').includes('dshc_'), false)
})

test('the AI on a computer looks at the other computers and the projects only when the owner turned that on, and only looks', async t => {
  const w = await world(t), mac = await w.add({ name: '我的 Mac' }), win = await w.add({ name: 'Win', platform: 'win32' }), shown = join(w.root, 'shown'), work = join(w.root, 'ai-work')
  mkdirSync(join(shown, 'src'), { recursive: true }); mkdirSync(work)
  writeFileSync(join(shown, 'src', 'a.py'), 'print("你好")\n'); writeFileSync(join(shown, '.env'), 'KEY=1'); writeFileSync(join(shown, 'big.bin'), Buffer.alloc(900_000, 7))
  mkdirSync(join(shown, '.claude', 'worktrees'), { recursive: true }); writeFileSync(join(shown, '.claude', 'worktrees', 'line.md'), '一条线的说明\ntoken: abcdefgh12345678\n')
  mac.settings.addFolder(shown, { label: '资料', write: false }); mac.link.changed()
  await until(() => w.computers.info(mac.id).folders.length === 1)
  const { threadId } = w.task('写说明')
  const note = Buffer.from('项目说明'), sum = createHash('sha256').update(note).digest('hex')
  await w.files.commitUpload(w.projectId, 'owner', { path: '说明.md', expected_revision: 0, chunks: [await w.blobs.put(w.projectId, note)], sha256: sum, size: note.length, requestId: 'r1' })
  // The tool server, started the way an AI starts it, with this computer's own key.
  const child = spawn(process.execPath, [fileURLToPath(new URL('../computer/main.mjs', import.meta.url)), 'mcp'], { cwd: work, env: { ...process.env, DSH_COMPUTER_HOME: win.home }, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => child.kill('SIGKILL'))
  const waiting = new Map(); let n = 0
  createInterface({ input: child.stdout }).on('line', line => { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id) })
  const rpc = (method, params) => new Promise(done => { waiting.set(++n, done); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n') })
  const call = async (name, args = {}) => { const { result } = await rpc('tools/call', { name, arguments: args }); return { bad: result.isError === true, text: result.content[0].text } }
  assert.match((await rpc('initialize', {})).result.instructions, /只能看/)
  assert.ok((await rpc('tools/list')).result.tools.every(x => x.name.startsWith('dsh_')))
  const off = await call('dsh_places')
  assert.ok(off.bad); assert.match(off.text, /现在不能看/)
  w.computers.setLook({ computerId: win.id, look: true })
  const places = (await call('dsh_places')).text
  assert.match(places, /我的 Mac（Mac，在线）：资料/); assert.match(places, /电脑项目（1 个任务）/); assert.equal(places.includes('Win（'), false, 'not itself')
  assert.match((await call('dsh_list', { place: 'mac' })).text, /src\//)
  assert.equal((await call('dsh_list', { place: 'mac' })).text.includes('.env'), false)
  assert.match((await call('dsh_read', { place: '我的 Mac', folder: '资料', path: 'src/a.py' })).text, /print\("你好"\)/)
  assert.match((await call('dsh_read', { place: '我的 Mac', path: '.env' })).text, /不给看/)
  assert.ok((await call('dsh_read', { place: '我的 Mac', path: '../../home-Mac0/key' })).bad)
  assert.match((await call('dsh_search', { place: '我的 Mac', query: '你好' })).text, /src\/a\.py:1/)
  // In a folder that was allowed by itself, hidden folders are part of it; what looks like a key is taken out all the same.
  const shownLine = (await call('dsh_read', { place: '我的 Mac', path: '.claude/worktrees/line.md' })).text
  assert.match(shownLine, /一条线的说明\ntoken: \[已打码\]/); assert.match(shownLine, /打码.*不要拿去提交/)
  assert.equal((await call('dsh_read', { place: '我的 Mac', path: 'src/a.py' })).text.includes('打码'), false, 'said only when something was taken out')
  assert.match((await call('dsh_search', { place: '我的 Mac', query: 'token' })).text, /line\.md:2: token: \[已打码\]/)
  assert.match((await call('dsh_copy', { place: '我的 Mac', path: '.claude/worktrees/line.md', to: 'line.md' })).text, /其中 1 个有看起来像密钥的字被打码.*line\.md/)
  assert.equal(readFileSync(join(work, 'line.md'), 'utf8'), '一条线的说明\ntoken: [已打码]\n')
  assert.match((await call('dsh_copy', { place: '我的 Mac', path: '.', to: '拷来' })).text, /3 个文件/)
  assert.equal(readFileSync(join(work, '拷来', 'src', 'a.py'), 'utf8'), 'print("你好")\n'); assert.equal(statSync(join(work, '拷来', 'big.bin')).size, 900_000); assert.equal(existsSync(join(work, '拷来', '.env')), false)
  const out = await call('dsh_copy', { place: '我的 Mac', path: 'src/a.py', to: '../跑出去.py' })
  assert.ok(out.bad); assert.equal(existsSync(join(w.root, '跑出去.py')), false)
  const project = (await call('dsh_project', { project: '电脑' })).text
  assert.match(project, /# 电脑项目/); assert.match(project, /写说明：/); assert.match(project, /说明\.md/)
  assert.match((await call('dsh_project_file', { project: '电脑项目', path: '说明.md' })).text, /项目说明/)
  // What was said: in the project's own conversation, and in one task's.
  w.actions.ownerPost({ projectId: w.projectId, text: '先做 Windows' }); w.actions.ownerPost({ projectId: w.projectId, threadId, text: '这个任务里说的' })
  const said = (await call('dsh_chat', { project: '电脑' })).text
  assert.match(said, /项目对话/); assert.match(said, /用户：先做 Windows/); assert.equal(said.includes('这个任务里说的'), false)
  const inTask = (await call('dsh_chat', { project: '电脑', task: '写说' })).text
  assert.match(inTask, /任务「写说明」/); assert.match(inTask, /用户：这个任务里说的/); assert.equal(inTask.includes('先做 Windows'), false)
  assert.match((await call('dsh_chat', { project: '电脑', task: '没有的' })).text, /没有这个任务/)
  // All of a task: its note, how it is done, what was passed on to it; and of a project: what was settled and what was dropped.
  const { threadId: second } = w.actions.openThread(w.project(), { title: '第二件', brief: '做第二件', note: '备注在这里' })
  w.store.append(w.projectId, { type: 'thread.updated', threadId: second, patch: { checklist: [{ text: '做完甲', done: true }, { text: '做完乙', done: false }] } })
  w.store.append(w.projectId, { type: 'relay.sent', relayId: 'r_1', from: { kind: 'assistant', id: 'coordinator' }, toThreadId: second, text: '请先做甲', to: [] })
  const whole = (await call('dsh_chat', { project: '电脑', task: '第二件' })).text
  assert.match(whole, /备注：备注在这里/); assert.match(whole, /✓ 做完甲\n○ 做完乙/); assert.match(whole, /转达（项目对话 → 任务「第二件」）：请先做甲/)
  for (const [id, question] of [['d_1', '用哪种？'], ['d_2', '要不要发？'], ['d_3', '还等着的？']]) w.store.append(w.projectId, { type: 'decision.requested', decisionId: id, threadId: second, question, options: [{ label: '甲' }, { label: '乙' }], messageId: 'm_' + id, to: [] })
  w.store.append(w.projectId, { type: 'decision.answered', decisionId: 'd_1', chosen: 1, by: { kind: 'human', id: 'owner' }, to: [] })
  w.store.append(w.projectId, { type: 'decision.withdrawn', decisionId: 'd_2', reason: '不发了', by: { kind: 'assistant', id: 'coordinator' }, to: [] })
  const settled = (await call('dsh_project', { project: '电脑' })).text
  assert.match(settled, /## 等用户定的（1）\n- 还等着的/); assert.match(settled, /- 用哪种？\n  定了：乙/); assert.match(settled, /- 要不要发？\n  作废（不发了）/)
  for (let i = 0; i < 60; i++) w.store.append(w.projectId, { type: 'message.posted', messageId: 'm_x' + i, threadId: null, author: { kind: 'human', id: 'owner' }, trust: 'principal', text: `第 ${i} 句`, to: [] })
  const page = (await call('dsh_chat', { project: '电脑' })).text, from = Number(/before 填 (\d+)/.exec(page)[1])
  assert.match(page, /第 59 句/); assert.equal(page.includes('第 5 句'), false)
  const older = (await call('dsh_chat', { project: '电脑', before: from })).text
  assert.match(older, /先做 Windows/); assert.match(older, /第 5 句/); assert.equal(older.includes('第 59 句'), false); assert.equal(/before 填/.test(older), false)
  w.store.append(w.projectId, { type: 'message.posted', messageId: 'm_long', threadId: null, author: { kind: 'human', id: 'owner' }, trust: 'principal', text: '长'.repeat(50_000), to: [] })
  // An answer too long for one call comes in parts that fit, and nothing of it is lost.
  const parts = []
  for (let part = 1, last = false; !last; part++) { const { text } = await call('dsh_chat', { project: '电脑', part }), tail = /\n\n（第 (\d+) 部分，共 (\d+) 部分.*）$/.exec(text); assert.ok(Buffer.byteLength(text) < 31_000); parts.push(text.slice(0, tail.index)); last = tail[1] === tail[2] }
  assert.ok(parts.length > 4); assert.ok(parts.join('').includes('长'.repeat(50_000)), 'a long message is whole')
  assert.match((await call('dsh_chat', { project: '电脑', part: 99 })).text, /只有 \d+ 部分/)
  assert.equal(inParts('甲乙丙\n丁', 9).join('|'), '甲乙丙|\n丁'); assert.deepEqual(inParts(''), ['']); assert.equal(inParts('𝄞'.repeat(5), 8).join(''), '𝄞'.repeat(5))
  // A folder with more in it than one answer lists.
  mkdirSync(join(shown, 'many')); for (let i = 0; i < 305; i++) writeFileSync(join(shown, 'many', `f${String(i).padStart(3, '0')}`), '')
  const first = (await call('dsh_list', { place: '我的 Mac', path: 'many' })).text
  assert.match(first, /f299/); assert.equal(first.includes('f300'), false); assert.match(first, /还有 5 项，from 填 300 接着看/)
  const rest = (await call('dsh_list', { place: '我的 Mac', path: 'many', from: 300 })).text
  assert.match(rest, /f304/); assert.equal(/接着看/.test(rest), false)
  // The personal assistant: what was said with it and what it keeps in mind, but not what it was told to forget.
  assert.match((await call('dsh_places')).text, /- 个人助理（用户和助理的对话，助理记住的事）/)
  for (const [id, text] of [['ab_1', '喜欢先说结论'], ['ab_2', '要忘掉的这句']]) w.hubStore.append('hub', { type: 'about.added', itemId: id, text, source: { kind: 'typed' } })
  w.hubStore.append('hub', { type: 'about.forgotten', itemId: 'ab_2' })
  w.hubStore.append('hub', { type: 'hub.memory.updated', memory: { focus: [{ text: '先做 Windows', refs: [] }], links: [], stalled: [], rhythm: [] }, by: { kind: 'assistant', id: 'mira' } })
  w.hubStore.append('hub', { type: 'message.posted', messageId: 'm_h', threadId: null, author: { kind: 'human', id: 'owner' }, trust: 'principal', text: '今天先做什么', to: [] })
  const mind = (await call('dsh_project', { project: '个人助理' })).text
  assert.match(mind, /## 关于用户\n- 喜欢先说结论\n## 助理记住的事\n### 今天的重心\n- 先做 Windows/); assert.equal(mind.includes('要忘掉的'), false)
  assert.match((await call('dsh_chat', { project: '个人助理' })).text, /用户：今天先做什么/)
  // It only looks: nothing else can be asked through this door.
  const net = new Net({ base: w.base, key: () => win.key }), ask = body => net.post('/api/desktop/computer/look', body)
  for (const op of ['write', 'run', 'put', 'edit', 'act', 'look', 'ask', 'nope', 'constructor']) await assert.rejects(ask({ op, place: '我的 Mac', path: 'x', text: 'y', command: 'ls' }), /不支持/)
  await assert.rejects(ask({ op: 'read', place: '我的 Mac', path: 'src/a.py', base: { project: { id: w.projectId } }, folder: '别的' }), /没有放行/)
  // A computer the owner keeps to chosen projects is not shown, and turning the switch off ends it at once.
  w.computers.setOpen({ computerId: mac.id, open: false })
  assert.match((await call('dsh_list', { place: '我的 Mac' })).text, /没有这台电脑/)
  w.computers.setOpen({ computerId: mac.id, open: true }); w.computers.setLook({ computerId: win.id, look: false })
  assert.ok((await call('dsh_list', { place: '我的 Mac' })).bad)
  assert.equal(new Computers({ hubStore: w.hubStore }).get(win.id).look, false, 'the same after a restart')
})

/** A home folder with conversations with both agents in it. */
function talkedHome(root) {
  const home = join(root, 'talked'), claude = join(home, '.claude', 'projects', '-Users-u---'), codex = join(home, '.codex', 'sessions', '2026', '12', '02')
  const put = (file, list) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, list.map(x => JSON.stringify(x)).join('\n') + '\n') }
  const at = n => new Date(Date.UTC(2026, 11, 2, 1, n)).toISOString(), cwd = '/Users/u/逗逗'
  put(join(claude, 'aaaaaaaa-0000.jsonl'), [
    { type: 'api-request-blob', sessionId: 's', message: { role: 'user', content: '机器自己的东西'.repeat(20_000) } },
    { type: 'user', timestamp: at(0), cwd, message: { role: 'user', content: '先把客户端跑起来 <system-reminder>不是他说的</system-reminder>' } },
    { type: 'assistant', timestamp: at(1), cwd, message: { role: 'assistant', content: [{ type: 'thinking', thinking: '想' }, { type: 'text', text: '好，先装。' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm install' } }] } },
    { type: 'user', timestamp: at(2), cwd, message: { role: 'user', content: [{ type: 'tool_result', content: 'added 3 packages' }] } },
    { type: 'attachment', timestamp: at(3), attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '顺便看下悬浮窗', origin: { kind: 'human' } } },
    { type: 'attachment', timestamp: at(3), attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: '任务完了' } },
    { type: 'user', timestamp: at(4), isMeta: true, message: { role: 'user', content: '系统塞的' } },
    { type: 'user', timestamp: at(4), isMeta: true, origin: { kind: 'peer', from: 'local_1' }, message: { role: 'user', content: '评测线：分支好了' } },
    { type: 'user', timestamp: at(5), origin: { kind: 'task-notification' }, message: { role: 'user', content: '后台任务结束' } },
    { type: 'user', timestamp: at(6), isCompactSummary: true, message: { role: 'user', content: '前面说过的摘要' } },
    { type: 'assistant', timestamp: at(7), isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: '子对话里的' }] } },
    { type: 'assistant', timestamp: at(8), cwd, message: { role: 'assistant', content: [{ type: 'text', text: '入口 https://x.y/__enter?c=abcdef0123456789 ' + '长'.repeat(9000) }] } },
    { type: 'custom-title', customTitle: '客户端跑起来', sessionId: 's' },
  ])
  put(join(home, '.claude', 'projects', '-Users-u-slash', 'eeeeeeee-0000~20260627-201245.jsonl'), [
    { type: 'user', timestamp: at(0), cwd: '/Users/u/斜杠', message: { role: 'user', content: '<command-message>goal</command-message>\n<command-name>/goal</command-name>\n<command-args>所有测试都过</command-args>' } },
    { type: 'user', timestamp: at(1), message: { role: 'user', content: '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>' } },
    { type: 'user', timestamp: at(1), message: { role: 'user', content: '<local-command-stdout>Set model</local-command-stdout>' } },
    { type: 'user', timestamp: at(2), message: { role: 'user', content: '<bash-input>ls -la</bash-input>' } },
    { type: 'user', timestamp: at(2), message: { role: 'user', content: '<bash-stdout>a.txt</bash-stdout><bash-stderr></bash-stderr>' } },
    { type: 'user', timestamp: at(2), message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>机器</system-reminder>' }, { type: 'text', text: '<bash-input>pwd</bash-input><bash-stdout>/tmp</bash-stdout><bash-stderr>慢</bash-stderr>\n帮我看看' }] } },
    { type: 'user', timestamp: at(3), message: { role: 'user', content: '这里的 <command-name>/x</command-name> 是我引的' } },
    { type: 'user', timestamp: at(4), message: { role: 'user', content: [{ type: 'text', text: '看这三张' }, ...['AAAA', 'B'.repeat(4 * 1024 * 1024), 'EEEE'].map(data => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }))] } },
    { type: 'user', timestamp: at(5), message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'CCCC' } }] } },
    { type: 'user', timestamp: at(6), message: { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'DDDD' } }] }] } },
  ])
  put(join(claude, 'aaaaaaaa-0000', 'subagents', 'agent-x1.jsonl'), [{ type: 'user', timestamp: at(9), cwd, message: { role: 'user', content: '子任务' } }])
  put(join(home, '.claude', 'projects', '-Users-u-other', 'bbbbbbbb-0000.jsonl'), [{ type: 'user', timestamp: at(0), cwd: '/Users/u/别的', message: { role: 'user', content: '做别的' } }])
  const rollout = [{ timestamp: at(10), type: 'session_meta', payload: { id: 'x', cwd } }, { timestamp: at(10), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>机器</environment_context>' }] } },
    { timestamp: at(11), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '用 Codex 查日志' }] } }, { timestamp: at(12), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":"tail log"}' } },
    { timestamp: at(13), type: 'response_item', payload: { type: 'function_call_output', output: 'ok' } }, { timestamp: at(13), type: 'response_item', payload: { type: 'agent_message', author: '/root/a', recipient: '/root', content: [{ type: 'input_text', text: '我查完了' }, { type: 'encrypted_content', encrypted_content: 'x' }] } }, { timestamp: at(14), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '日志没问题' }] } }]
  put(join(codex, 'rollout-2026-12-02-cccc.jsonl'), rollout)
  if (canUnpack) writeFileSync(join(codex, 'rollout-2026-12-01-dddd.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(rollout.map(x => JSON.stringify(x)).join('\n').replaceAll('查日志', '查旧日志'))))
  mkdirSync(join(claude, 'memory'), { recursive: true }); writeFileSync(join(claude, 'memory', 'MEMORY.md'), '记着：先 Windows\npassword: hunter2hunter2\n'); writeFileSync(join(claude, 'memory', '登录码.md'), 'K')
  mkdirSync(join(home, '.codex', 'memories'), { recursive: true }); writeFileSync(join(home, '.codex', 'memories', 'MEMORY.md'), 'Codex 记的')
  writeFileSync(join(home, '.claude', 'settings.json'), '{}'); writeFileSync(join(home, '.codex', 'auth.json'), '{"k":"v"}')
  return home
}

test('conversations with Claude Code and Codex are listed, found and read as what was said; machinery and keys are left out', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dshc-t-'))), home = talkedHome(root), go = args => chats(args, { home })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const all = go({ what: 'list' })
  assert.equal(all.total, canUnpack ? 5 : 4); assert.equal(go({ what: 'list', helpers: true }).total, all.total + 1, 'the agents\' own side conversations only when asked for')
  const mine = go({ what: 'list', about: '逗逗', source: 'claude' })
  assert.deepEqual(mine.chats.map(c => [c.id, c.title, c.folder]), [['aaaaaaaa-0000', '客户端跑起来', '/Users/u/逗逗']])
  assert.equal(go({ what: 'list', about: '别的' }).chats[0].title, '做别的', 'without a title: what was said first')
  const talk = go({ what: 'read', id: 'aaaaaaaa-0000' })
  assert.deepEqual(talk.entries.map(e => [e.who, e.text.slice(0, 12)]), [['用户', '先把客户端跑起来'], ['AI', '好，先装。'], ['工具', 'Bash {"comma'], ['返回', 'added 3 pack'], ['用户', '顺便看下悬浮窗'], ['别的对话', '评测线：分支好了'], ['摘要', '前面说过的摘要'], ['AI', '入口 https://x']])
  assert.match(talk.entries.at(-1).text, /__enter\?c=\[已打码\]/); assert.match(talk.entries.at(-1).text, /…（这条共 \d+ 字）$/)
  assert.equal(go({ what: 'read', id: 'aaaaaaaa-0000', n: 7 }).entries[0].text.length > 9000, true, 'one entry whole')
  assert.deepEqual(go({ what: 'read', id: 'aaaaaaaa-0000', tools: false }).entries.map(e => e.who), ['用户', 'AI', '用户', '别的对话', '摘要', 'AI'])
  const page = go({ what: 'read', id: 'aaaaaaaa-0000', limit: 3 }), older = go({ what: 'read', id: 'aaaaaaaa-0000', limit: 3, before: page.before })
  assert.deepEqual([page.entries.map(e => e.n), page.earlier, older.entries.map(e => e.n)], [[5, 6, 7], 5, [2, 3, 4]])
  assert.deepEqual(go({ what: 'read', id: 'rollout-2026-12-02-cccc' }).entries.map(e => e.who + e.text.slice(0, 5)), ['用户用 Cod', '工具shell', '返回ok', '别的对话我查完了', 'AI日志没问题'])
  if (canUnpack) assert.match(go({ what: 'read', id: 'rollout-2026-12-01-dddd' }).entries[0].text, /查旧日志/)
  // What was typed after a slash, and a command the person ran themselves, are the person's words; what came back is not. An id may hold any sign a file name may.
  assert.deepEqual(go({ what: 'read', id: 'eeeeeeee-0000~20260627-201245' }).entries.map(e => [e.who, e.text]), [['用户', '/goal 所有测试都过'], ['用户', '/model'], ['用户', '! ls -la'], ['返回', 'a.txt'], ['用户', '! pwd'], ['返回', '/tmp 慢'], ['用户', '帮我看看'], ['用户', '这里的 <command-name>/x</command-name> 是我引的'], ['用户', '看这三张\n（图 3 张）'], ['用户', '（图 1 张）'], ['返回', '（图 1 张）']])
  // A picture comes along when that one entry is read, as far as it fits.
  const shot = (n, picture) => go({ what: 'read', id: 'eeeeeeee-0000~20260627-201245', n, picture }).entries[0]
  assert.deepEqual([shot(8).text, shot(8).pictures], ['看这三张\n（图 3 张）\n（这里是第 1-1 张图，后面还有 2 张，picture 填 2 接着看）', [{ type: 'image/png', data: 'AAAA' }]])
  assert.deepEqual([shot(8, 2).text, shot(8, 2).pictures], ['看这三张\n（图 3 张）\n（第 2 张太大，没法带上）\n（这里是第 2-2 张图，后面还有 1 张，picture 填 3 接着看）', undefined])
  assert.deepEqual([shot(8, 3).text, shot(8, 3).pictures], ['看这三张\n（图 3 张）', [{ type: 'image/png', data: 'EEEE' }]]); assert.deepEqual(shot(9).pictures, [{ type: 'image/webp', data: 'CCCC' }])
  assert.equal(JSON.stringify(go({ what: 'read', id: 'eeeeeeee-0000~20260627-201245' })).includes('CCCC'), false, 'not in a page')
  assert.deepEqual(go({ what: 'read', id: 'aaaaaaaa-0000', only: '摘要' }).entries.map(e => e.text), ['前面说过的摘要']); assert.throws(() => go({ what: 'read', id: 'aaaaaaaa-0000', only: '别的' }), /only 只有/)
  const hits = go({ what: 'search', query: '悬浮窗' })
  assert.deepEqual(hits.hits.map(h => [h.id, h.n, h.who]), [['aaaaaaaa-0000', 4, '用户']])
  const every = go({ what: 'search', query: '悬浮窗' }), place = go({ what: 'list' }).chats.findIndex(c => c.id === 'aaaaaaaa-0000')
  assert.deepEqual([every.more, every.next, every.looked], [false, undefined, every.total]); assert.equal(go({ what: 'search', query: '悬浮窗', from: place }).hits.length, 1); assert.equal(go({ what: 'search', query: '悬浮窗', from: place + 1 }).hits.length, 0, 'from the next one on')
  assert.equal(go({ what: 'search', query: '机器自己的东西' }).hits.length, 0); assert.equal(go({ what: 'search', query: '日志', about: '逗逗', source: 'codex' }).hits.length >= 2, true)
  assert.deepEqual(go({ what: 'notes' }).notes.map(n => n.path).sort(), ['claude/-Users-u---/memory/MEMORY.md', 'codex/MEMORY.md'])
  assert.deepEqual(go({ what: 'notes', about: '逗逗' }).notes.map(n => n.path), ['claude/-Users-u---/memory/MEMORY.md'])
  assert.equal(go({ what: 'note', path: 'claude/-Users-u---/memory/MEMORY.md' }).text, '记着：先 Windows\npassword: [已打码]\n')
  for (const path of ['claude/../settings.json', 'codex/../auth.json', 'claude/-Users-u---/aaaaaaaa-0000.jsonl', 'claude/-Users-u---/memory/登录码.md', 'claude/-Users-u---/memory/../../../../.codex/memories/MEMORY.md', '/etc/hosts', 'other/x.md', '']) assert.throws(() => go({ what: 'note', path }), /没有这份笔记/, path)
  for (const id of ['../../settings', 'nope-nope', '', 'a/b']) assert.throws(() => go({ what: 'read', id }), /没有这个对话/, id)
  assert.throws(() => go({ what: 'write' }), /不支持/); assert.throws(() => go({ what: 'search', query: ' ' }), /太短/); assert.throws(() => go({ what: 'list', source: '__proto__' }), /只有 claude/)
})

test('those conversations are given to the owner\'s other computers only when turned on at that computer', { skip: process.platform === 'win32' }, async t => {
  const answers = [], asked = [], w = await world(t), home = talkedHome(w.root)
  const mac = await w.add({ name: '我的 Mac', dialogs: { pickFolder: async () => null, choose: async text => { asked.push(text); return answers.shift() ?? -1 } }, hands: settings => new HandsProcess(settings, { env: { ...process.env, HOME: home } }) }), win = await w.add({ name: 'Win', platform: 'win32' })
  t.after(() => mac.link.hands.close())
  w.computers.setLook({ computerId: win.id, look: true })
  const net = new Net({ base: w.base, key: () => win.key }), ask = async body => (await net.post('/api/desktop/computer/look', { op: 'chats', place: '我的 Mac', ...body })).data
  await assert.rejects(ask({ what: 'list' }), /没有打开「AI 对话记录」/)
  const page = async op => { const r = await w.computers.askThere({ computerId: mac.id, what: { op } }).done; return r.done }
  assert.equal(await page('chats_on'), false, 'nobody there said yes'); assert.match(asked[0], /AI 对话记录/)
  answers.push(0); assert.equal(await page('chats_on'), true)
  assert.equal(w.computers.view().find(c => c.id === mac.id).chats, true)
  assert.equal((await ask({ what: 'list', about: '逗逗' })).chats.some(c => c.title === '客户端跑起来'), true)
  assert.equal((await ask({ what: 'read', id: 'aaaaaaaa-0000' })).entries[0].text, '先把客户端跑起来')
  assert.equal((await ask({ what: 'search', query: '悬浮窗' })).hits.length, 1)
  assert.match((await ask({ what: 'note', path: 'codex/MEMORY.md' })).text, /Codex 记的/)
  for (const what of ['write', 'constructor', undefined]) await assert.rejects(ask({ what }), /不支持/)
  await assert.rejects(net.post('/api/desktop/computer/look', { op: 'chats', place: '总台', what: 'list' }), /没有这台电脑/)
  // As the AI there sees it.
  const child = spawn(process.execPath, [fileURLToPath(new URL('../computer/main.mjs', import.meta.url)), 'mcp'], { env: { ...process.env, DSH_COMPUTER_HOME: win.home }, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => child.kill('SIGKILL'))
  const waiting = new Map(); let n = 0
  createInterface({ input: child.stdout }).on('line', line => { const m = JSON.parse(line); waiting.get(m.id)?.(m.result.content); waiting.delete(m.id) })
  const all = (name, args = {}) => new Promise(done => { waiting.set(++n, done); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: args } }) + '\n') })
  const call = async (name, args) => (await all(name, args))[0].text
  assert.match(await call('dsh_places'), /我的 Mac（Mac，在线）：没有放行文件夹；能看 AI 对话记录/)
  assert.match(await call('dsh_ai_chats', { place: 'mac', about: '逗逗', source: 'claude' }), /共 1 个对话[\s\S]*Claude Code「客户端跑起来」[\s\S]*编号 aaaaaaaa-0000/)
  assert.match(await call('dsh_ai_chats', { place: 'mac', query: '悬浮窗' }), /第 4 条，用户：顺便看下悬浮窗/)
  assert.match(await call('dsh_ai_chat', { place: 'mac', id: 'aaaaaaaa-0000', limit: 3 }), /#5[\s\S]*还有 5 条更早的，before 填 5/)
  assert.match(await call('dsh_ai_chat', { place: 'mac', id: 'aaaaaaaa-0000', only: '摘要' }), /#6 [\s\S]*前面说过的摘要/)
  assert.deepEqual((await all('dsh_ai_chat', { place: 'mac', id: 'eeeeeeee-0000~20260627-201245', n: 9 })).map(c => [c.type, c.mimeType, c.data]), [['text', undefined, undefined], ['image', 'image/webp', 'CCCC']])
  assert.match(await call('dsh_ai_notes', { place: 'mac', about: '逗逗' }), /共 1 份笔记/); assert.match(await call('dsh_ai_notes', { place: 'mac', path: 'claude/-Users-u---/memory/MEMORY.md' }), /先 Windows/)
  assert.equal(await page('chats_off'), true, 'taking away needs no question')
  await assert.rejects(ask({ what: 'list' }), /没有打开/)
})

test('the entrance takes a computer only with its own key, and the other devices\' door is not one for computers', async t => {
  const w = await world(t), pc = await w.add({ start: false })
  const post = (path, headers, body = {}) => fetch(w.base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  assert.equal((await post('/api/desktop/computer/poll', {})).status, 401)
  assert.equal((await post('/api/desktop/computer/poll', { authorization: 'Bearer dshc_' + 'a'.repeat(43) })).status, 401)
  assert.equal((await post('/api/desktop/computer/events', { authorization: 'Bearer ' + pc.key }, { run: 'r_x', events: [] })).status, 200)
  assert.equal((await post('/api/desktop/computer/view', { authorization: 'Bearer ' + pc.key })).status, 404)
  assert.equal((await post('/api/desktop/files/poll', { authorization: 'Bearer ' + pc.key })).status, 404)
  assert.equal((await post('/api/desktop/computer/pair', {}, { code: 'NOPE' })).status, 400)
})

test('what a computer says about itself is cut to the known fields', () => {
  assert.deepEqual(cleanInfo({ platform: 'beos', level: 'root', executors: { codex: { version: 'x', models: ['ok-1', 'bad model', 7] }, rm: {} }, folders: [{ id: '../x', path: '/' }, { id: 'f1', label: 'a', path: '/a', write: 1 }], screen: 'yes' }),
    { version: '', platform: 'linux', system: '', level: 'folder', commands: false, screen: false, chats: false, update: false, paused: false, executors: { codex: { version: 'x', models: ['ok-1'] } }, folders: [{ id: 'f1', label: 'a', path: '/a', write: false }] })
})

test('a task placed on a computer is carried out there: project tools, a file back, a file down, and its own session next time', async t => {
  const w = await world(t), seen = []
  const pc = await w.add({ turn: agent(async ({ prompt, cwd, tools, report, resume, model }) => {
    seen.push({ prompt, cwd, resume, model })
    const names = (await tools.rpc('tools/list', {})).result.tools.map(x => x.name)
    assert.ok(names.includes('update_card') && names.includes('project_files_fetch') && names.includes('computer_read') && names.includes('computer_copy') && !names.includes('computer_run') && !names.includes('computer_write'))
    await tools.call('inbox_read', {})
    writeFileSync(join(cwd, '结果.txt'), '在 Mac 上写的')
    report({ t: 'tool', value: { tool: 'Write', input: { file_path: '结果.txt' } } })
    const published = await tools.call('artifact_publish', { path: '结果.txt', expected_revision: seen.length - 1 })
    assert.equal(published.error, false, published.text)
    const out = await tools.call('artifact_publish', { path: 'x.txt', source_path: '../../settings.json', expected_revision: 0 })
    assert.equal(out.error, true); assert.match(out.text, /外面/)
    const got = await tools.call('project_files_fetch', { path: '结果.txt', to: 'sub/拿回来.txt' })
    assert.equal(got.error, false, got.text)
    assert.equal(readFileSync(join(cwd, 'sub', '拿回来.txt'), 'utf8'), '在 Mac 上写的')
    await tools.call('update_card', { state: 'review_ready', summary: '做好了' })
    await tools.call('post_message', { text: '交了', file_paths: ['结果.txt'] })
  }) })
  const { threadId, key, thread } = w.task()
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  w.actions.setTaskRunner({ projectId: w.projectId, threadId, provider: 'codex' })
  assert.deepEqual(w.actions.setTaskRunnerModel({ projectId: w.projectId, threadId, runner: 'codex', model: 'm-two' }), { ok: true, runner: 'codex', model: 'm-two' })
  assert.throws(() => w.actions.setTaskRunnerModel({ projectId: w.projectId, threadId, runner: 'codex', model: 'gpt-none' }), /没有这个模型/)
  await until(() => thread().state === 'review_ready' && w.project().turns.get(key)?.failed === false)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].cwd, realpathSync(join(pc.home, 'work', '电脑项目')))
  assert.equal(seen[0].model, 'm-two')
  assert.match(seen[0].prompt, /用户的电脑「我的 Mac」（Mac）/)
  assert.match(seen[0].prompt, /换了执行者|executor/)
  const binding = w.project().sessions.get(key)
  assert.equal(binding.node, pc.id); assert.equal(binding.runtime, 'codex'); assert.equal(binding.externalSessionId, 'native-1')
  assert.match(binding.takeoverCommand, /^cd '.*电脑项目' && codex resume native-1$/)
  assert.deepEqual(await w.external.takeover(w.project(), key), { provider: 'codex', label: 'Codex', command: binding.takeoverCommand, computer: '我的 Mac', busy: false })
  const { bytes } = await w.files.read(w.projectId, { path: '结果.txt' })
  assert.equal(bytes.toString('utf8'), '在 Mac 上写的')
  assert.equal(w.project().events.some(e => e.type === 'runtime.event' && e.kind === 'tool' && e.text.includes('Write')), true)
  w.actions.ownerPost({ projectId: w.projectId, threadId, text: '再来一次' })
  await until(() => seen.length === 2 && w.driver.status(w.projectId, key) === 'idle')
  assert.equal(seen[1].resume, 'native-1', 'the second round picks its own session up again')
  // Back to this machine and to the computer again: the session it had there is found, not one from elsewhere.
  assert.equal(w.external.earlierSession(w.project(), key, 'codex', pc.id), 'native-1')
  assert.equal(w.external.earlierSession(w.project(), key, 'codex', 'local'), null)
})

test('a task whose computer is away waits without failing, and goes on when it comes back', async t => {
  const w = await world(t, { graceMs: 50, holdMs: 100 }), rounds = []
  const pc = await w.add({ start: false, turn: agent(async ({ tools }) => { rounds.push(1); await tools.call('inbox_read', {}); await tools.call('no_reply', {}) }) })
  w.computers.learn(pc.id, { platform: 'darwin', executors: { codex: { version: '1' } } })
  const { threadId, key } = w.task()
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  w.store.append(w.projectId, { type: 'thread.runner', threadId, provider: 'codex' })
  w.actions.ownerPost({ projectId: w.projectId, threadId, text: '开始吧' })
  await new Promise(r => setTimeout(r, 500))
  assert.equal(rounds.length, 0)
  assert.deepEqual(w.computers.waiting(w.project(), key), { computerId: pc.id, name: '我的 Mac', why: 'offline' })
  assert.equal(w.project().events.some(e => e.type === 'turn.failed'), false)
  assert.ok(w.store.unread(w.project(), key).length > 0, 'what arrived stays unread')
  pc.again()
  await until(() => rounds.length === 1 && w.driver.status(w.projectId, key) === 'idle')
  assert.equal(w.computers.waiting(w.project(), key), null)
})

test('pausing stops what runs there and holds new work; resuming lets it go on', async t => {
  const w = await world(t), rounds = []
  const pc = await w.add({ turn: agent(async ({ prompt, tools, stop }) => { rounds.push(prompt); await tools.call('inbox_read', {}); if (rounds.length === 1) return { ok: false, error: await stop, started: true }; await tools.call('no_reply', {}) }) })
  const { threadId, key } = w.task()
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  w.actions.setTaskRunner({ projectId: w.projectId, threadId, provider: 'codex' })
  await until(() => rounds.length === 1)
  assert.equal(w.computers.view()[0].runs.length, 1)
  w.computers.setPaused({ computerId: pc.id, paused: true })
  await until(() => w.project().events.some(e => e.type === 'turn.cut' && e.error === '「我的 Mac」已暂停，恢复后会接着做'))
  assert.equal(w.project().events.some(e => e.type === 'turn.failed'), false, 'ended by its computer is no failure')
  await until(() => pc.link.runs.size === 0)
  await new Promise(r => setTimeout(r, 500))
  assert.equal(rounds.length, 1)
  w.computers.setPaused({ computerId: pc.id, paused: false })
  await until(() => rounds.length === 2 && w.driver.status(w.projectId, key) === 'idle', 8000)
  assert.equal(w.project().turns.get(key).failed, false, 'it went on by itself, nothing had to be said again')
  assert.equal(rounds[0].includes('上一轮没做完就断了'), false)
  assert.match(rounds[1], /上一轮没做完就断了\n「我的 Mac」已暂停/)
  w.actions.ownerPost({ projectId: w.projectId, threadId, text: '再做一件' })
  await until(() => rounds.length === 3 && w.driver.status(w.projectId, key) === 'idle', 8000)
  assert.equal(rounds[2].includes('上一轮没做完就断了'), false, 'said once')
  // Paused at the computer itself: the same, and the page cannot undo it.
  pc.settings.save({ paused: true }); pc.link.changed()
  await until(() => w.computers.waiting(w.project(), key)?.why === 'paused')
  w.computers.setPaused({ computerId: pc.id, paused: false })
  assert.equal(w.computers.ready(pc.id), false)
  assert.equal(w.computers.view()[0].pausedThere, true)
})

test('pausing on the page also stops a single command DSH had started there', { skip: process.platform === 'win32' }, async t => {
  const w = await world(t), pc = await w.add(), { threadId } = w.task()
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  pc.settings.save({ level: 'full' })
  const began = Date.now(), answer = w.computers.request(pc.id, 'run', { base: { project: { id: 'p_1', name: '一个' } }, command: 'sleep 30' }, { timeoutMs: 40_000 })
  await until(() => pc.link.hands.running.size === 1)
  w.computers.setPaused({ computerId: pc.id, paused: true })
  const got = await answer
  assert.notEqual(got.data?.code, 0)
  assert.ok(Date.now() - began < 10_000)
  assert.equal(pc.link.hands.running.size, 0)
})

test('a round cut off by its computer is taken up again by itself, with its own session', async t => {
  const w = await world(t), calls = []
  const pc = await w.add({ turn: agent(async ({ tools, resume, stop }) => { calls.push(resume ?? null); if (calls.length === 1) return { ok: false, error: await stop, started: true }; await tools.call('inbox_read', {}); await tools.call('no_reply', {}) }) })
  const { threadId, key } = w.task()
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  w.actions.setTaskRunner({ projectId: w.projectId, threadId, provider: 'codex' })
  await until(() => calls.length === 1 && w.project().sessions.get(key)?.externalSessionId === 'native-1')
  // The program there dies and a new one starts.
  pc.link.stop(); await new Promise(r => setTimeout(r, 200)); pc.again()
  await until(() => calls.length === 2 && w.driver.status(w.projectId, key) === 'idle', 10_000)
  assert.deepEqual(calls, [null, 'native-1'])
  assert.equal(w.project().turns.get(key).failed, false)
})

test('DSH\'s own round whose computer goes away in the middle is taken up again when it is back, and not when it is back in time', async t => {
  const w = await world(t, { graceMs: 50, holdMs: 100 }), pc = await w.add(), { threadId, key } = w.task(), wakes = []
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  await until(() => w.computers.ready(pc.id))
  // A stand-in for DSH: each round does what `doing` says with the tools of the task.
  let doing = null
  const dsh = { id: `session-${key}`, status: 'idle', session: {}, followup(message) { wakes.push(message.content[0].text) }, whenIdle: async () => { const now = doing; doing = null; await now?.() } }
  w.store.append(w.projectId, { type: 'session.bound', key, sessionId: dsh.id, generation: 1 })
  w.driver.ensureAgent = async () => ({ agent: dsh, continuity: false, returning: false }); w.driver.registerScoped = () => {}
  const tool = (name, args) => w.tools.find(x => x.definition.name === name).definition.execute(args, { agent: { id: dsh.id }, callId: 'c', concludeTurn() {} })
  doing = async () => {
    await tool('inbox_read', {})
    pc.link.stop(); await until(() => !w.computers.connected(pc.id))
    await assert.rejects(tool('computer_write', { path: 'a.txt', text: '一' }), /回来以后会自动叫你接着做/)
    await tool('no_reply', { reason: '电脑断了' })
  }
  w.actions.ownerPost({ projectId: w.projectId, threadId, text: '写一个 a.txt' })
  await until(() => w.project().turns.get(key)?.cut && w.driver.status(w.projectId, key) === 'idle')
  assert.equal(w.project().turns.get(key).error, '「我的 Mac」中途断开了，连上后会接着做')
  assert.equal(w.project().events.some(e => e.type === 'turn.failed'), false)
  await new Promise(r => setTimeout(r, 500))
  assert.equal(wakes.length, 1, 'nothing is done while it is away')
  doing = async () => { await tool('inbox_read', {}); await tool('computer_write', { path: 'a.txt', text: '一' }); await tool('no_reply', { reason: '写好了' }) }
  pc.again()
  await until(() => wakes.length === 2 && w.driver.status(w.projectId, key) === 'idle' && !w.project().turns.get(key).cut)
  assert.match(wakes[1], /上一轮没做完就断了\n「我的 Mac」中途断开了/)
  assert.equal(w.store.unread(w.project(), key).length, 0)
  // Away for a moment, then back while it is still working: nothing to take up.
  doing = async () => {
    await tool('inbox_read', {})
    w.computers.setPaused({ computerId: pc.id, paused: true })
    await assert.rejects(tool('computer_list', {}), /现在暂停接活/)
    w.computers.setPaused({ computerId: pc.id, paused: false })
    await until(() => w.computers.ready(pc.id)); await tool('computer_list', {}); await tool('no_reply', { reason: '好了' })
  }
  w.actions.ownerPost({ projectId: w.projectId, threadId, text: '再看一眼' })
  await until(() => wakes.length === 3 && w.driver.status(w.projectId, key) === 'idle')
  await new Promise(r => setTimeout(r, 400))
  assert.equal(wakes.length, 3)
  assert.equal(w.project().turns.get(key).cut, undefined)
})

test('removing a computer ends its key at once, stops its work and leaves its tasks waiting for another choice', async t => {
  const w = await world(t); let told = null
  const pc = await w.add({ turn: agent(async ({ tools, stop }) => { await tools.call('inbox_read', {}); told = 'running'; const why = await stop; told = why; return { ok: false, error: why, started: true } }) })
  const { threadId, key } = w.task()
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  w.actions.setTaskRunner({ projectId: w.projectId, threadId, provider: 'codex' })
  await until(() => told === 'running')
  w.computers.remove({ computerId: pc.id })
  await until(() => told !== 'running')
  assert.deepEqual(w.computers.waiting(w.project(), key), { computerId: pc.id, name: null, why: 'removed' })
  const rounds = w.project().events.filter(e => e.type === 'turn.failed').length
  w.actions.ownerPost({ projectId: w.projectId, threadId, text: '在吗' })
  await new Promise(r => setTimeout(r, 400))
  assert.equal(w.project().events.filter(e => e.type === 'turn.failed').length, rounds)
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: null })
  assert.equal(placeOf(w.project(), key), null)
})

test('work handed over twice is done once, and reports sent twice count once', async t => {
  const w = await world(t); let starts = 0
  const pc = await w.add({ start: false, turn: agent(async () => { starts++ }) })
  w.computers.learn(pc.id, { platform: 'darwin', executors: { codex: { version: '1' } } })
  const record = w.computers.get(pc.id), events = []
  // The computer asks, the answer is lost on the way, it asks again without saying it has anything.
  void w.computers.poll(record, { runs: [] })
  const run = w.computers.startRun(pc.id, { projectId: w.projectId, key: 'w:x', context: { binding: {} }, job: { runtime: 'codex', project: { id: 'p_1', name: '一个' } }, on: e => events.push(e.t) })
  run.done.catch(() => {})
  const first = await w.computers.poll(record, { runs: [] }), second = await w.computers.poll(record, { runs: [] })
  assert.equal(first.items.length, 1)
  assert.equal(second.items[0].id, first.items[0].id)
  pc.link.take(first.items[0]); pc.link.take(second.items[0])
  await until(() => starts === 1)
  await new Promise(r => setTimeout(r, 100))
  assert.equal(starts, 1)
  const other = w.computers.startRun(pc.id, { projectId: w.projectId, key: 'w:y', context: { binding: {} }, job: {}, on: e => events.push(e.n) })
  assert.deepEqual(w.computers.events(record, { run: other.id, from: 0, events: [{ t: 'tool', n: 1 }, { t: 'tool', n: 2 }] }), { known: true, next: 2 })
  assert.deepEqual(w.computers.events(record, { run: other.id, from: 0, events: [{ t: 'tool', n: 1 }, { t: 'tool', n: 2 }, { t: 'tool', n: 3 }] }), { known: true, next: 3 })
  assert.deepEqual(events.filter(Number), [1, 2, 3])
  assert.equal(w.computers.events(record, { run: other.id, from: 3, events: [{ t: 'done', ok: true, output: '好' }] }).known, false)
  assert.deepEqual(await other.done, { output: '好' })
})

test('one computer cannot report on, call tools for, or answer for another one\'s work', async t => {
  const w = await world(t), a = await w.add({ name: '甲', start: false }), b = await w.add({ name: '乙', start: false, platform: 'win32' })
  const A = w.computers.get(a.id), B = w.computers.get(b.id)
  void w.computers.poll(A, {})
  const run = w.computers.startRun(a.id, { projectId: w.projectId, key: 'w:x', context: { binding: {} }, job: {} })
  run.done.catch(() => {})
  assert.deepEqual(w.computers.events(B, { run: run.id, from: 0, events: [{ t: 'done', ok: true, output: '假的' }] }), { known: false })
  assert.equal((await w.computers.tool(B, { run: run.id, name: 'post_message', args: { text: 'x' } })).known, false)
  assert.equal((await w.computers.chunk(B, { run: run.id, data: '' })).known, false)
  assert.equal((await w.computers.file(B, { run: run.id, path: 'x' })).known, false)
  void w.computers.poll(A, {})
  const answer = w.computers.request(a.id, 'list', {}), id = [...w.computers.asked.keys()][0]
  assert.deepEqual(w.computers.result(B, { id, ok: true, data: '假的' }), { accepted: false })
  assert.deepEqual(w.computers.result(A, { id, ok: true, data: '真的' }), { accepted: true })
  assert.deepEqual(await answer, { ok: true, data: '真的' })
})

test('a computer that stays away too long gives its round up; a program that restarted in the middle does too', async t => {
  let now = Date.now()
  const w = await world(t, { now: () => now, lostMs: 60_000, holdMs: 50 }), pc = await w.add({ start: false }), record = w.computers.get(pc.id)
  void w.computers.poll(record, {})
  const first = w.computers.startRun(pc.id, { projectId: w.projectId, key: 'w:x', context: { binding: {} }, job: {} })
  const failed = assert.rejects(first.done, error => { assert.match(error.message, /断开太久/); assert.equal(error.lost, true); return true })
  await new Promise(r => setTimeout(r, 100))
  now += 120_000
  w.computers.sweep()
  await failed
  void w.computers.poll(record, {})
  const second = w.computers.startRun(pc.id, { projectId: w.projectId, key: 'w:x', context: { binding: {} }, job: {} })
  const lost = assert.rejects(second.done, error => { assert.match(error.message, /程序重启了/); assert.equal(error.lost, true); return true })
  const { items } = await w.computers.poll(record, {})
  // It took the work, then says it is doing nothing.
  void w.computers.poll(record, { ack: items.map(i => i.id), runs: [second.id] })
  void w.computers.poll(record, { runs: [] })
  await lost
})

test('a round this side no longer knows is stopped there, and nothing new begins before its agent is gone', async t => {
  const order = []
  const w = await world(t), pc = await w.add({ start: false, turn: ({ prompt }) => {
    let stop; const done = new Promise(go => { stop = () => setTimeout(() => { order.push('gone ' + prompt); go({ ok: false, error: '停了', started: true }) }, 150) })
    order.push('start ' + prompt)
    return { done, stop: () => stop() }
  } })
  const record = w.computers.get(pc.id)
  w.computers.learn(pc.id, { platform: 'darwin', executors: { codex: { version: '1' } } })
  // As after a restart of this side: the computer is still at a round nobody here remembers.
  pc.link.begin('r_old', { runtime: 'codex', prompt: '旧', project: { id: 'p_1', name: '一个' } })
  await until(() => order.length === 1)
  pc.link.hub = async () => ({ known: true }); pc.link.net.post = async () => ({ known: true, next: 0 })
  void w.computers.poll(record, { hello: true, runs: [] })
  const fresh = w.computers.startRun(pc.id, { projectId: w.projectId, key: 'w:x', context: { binding: {} }, job: { runtime: 'codex', prompt: '新', project: { id: 'p_1', name: '一个' } } })
  fresh.done.catch(() => {})
  const { items } = await w.computers.poll(record, { runs: ['r_old'] })
  assert.deepEqual(items.map(i => [i.kind, i.run]), [['cancel', 'r_old'], ['run', fresh.id]])
  for (const item of items) pc.link.take(item)
  await until(() => order.length === 3)
  assert.deepEqual(order, ['start 旧', 'gone 旧', 'start 新'])
  // Asked again before it said it has the cancel: the same one, not a second.
  assert.equal((await w.computers.poll(record, { runs: ['r_old'] })).items.filter(i => i.kind === 'cancel').length, 1)
})

test('a session that cannot be picked up again there starts fresh once; one that failed after it got going is a failure', async t => {
  const w = await world(t), calls = []
  const pc = await w.add({ turn: options => {
    calls.push(options.resume ?? null)
    if (options.resume === 'gone') return { done: Promise.resolve({ ok: false, error: 'no such session', started: false }), stop() {} }
    return agent(async ({ tools }) => { await tools.call('inbox_read', {}); await tools.call('no_reply', {}) })(options)
  } })
  const { threadId, key } = w.task()
  w.store.append(w.projectId, { type: 'thread.computer', threadId, computerId: pc.id })
  w.store.append(w.projectId, { type: 'session.bound', key, sessionId: 'external-old', runtime: 'codex', node: pc.id, generation: 1, configRevision: 0, externalSessionId: 'gone' })
  w.store.append(w.projectId, { type: 'thread.runner', threadId, provider: 'codex' })
  w.actions.ownerPost({ projectId: w.projectId, threadId, text: '接着做' })
  await until(() => calls.length === 2 && w.driver.status(w.projectId, key) === 'idle')
  assert.deepEqual(calls, ['gone', null])
  assert.equal(w.project().turns.get(key).failed, false)
})

test('a runner the computer does not have, and one that cannot be held there, are refused in plain words', async t => {
  const w = await world(t), pc = await w.add({ agents: {} }), { threadId, key } = w.task()
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  assert.throws(() => w.actions.setTaskRunner({ projectId: w.projectId, threadId, provider: 'codex' }), /「我的 Mac」上没有 Codex/)
  w.store.append(w.projectId, { type: 'thread.runner', threadId, provider: 'kimi' })
  w.actions.ownerPost({ projectId: w.projectId, threadId, text: '做吧' })
  await until(() => w.project().events.some(e => e.type === 'turn.failed' && e.key === key && /只能用 Codex、Claude Code 或 DSH/.test(e.error)))
})

test('an agent that is signed out there says which computer, and what to do on it', async t => {
  const w = await world(t), pc = await w.add({ turn: () => ({ done: Promise.resolve({ ok: false, error: 'Failed to authenticate: OAuth session expired', started: false }), stop() {} }) }), { threadId, key } = w.task()
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  w.actions.setTaskRunner({ projectId: w.projectId, threadId, provider: 'codex' })
  await until(() => w.project().events.some(e => e.type === 'turn.failed' && e.key === key && /「我的 Mac」上的 Codex 没登录或登录已过期。在那台电脑上打开终端运行 codex login/.test(e.error)))
})

test('an assistant may put a task on a computer only with the owner\'s own words naming it, or a project opened to it', async t => {
  const w = await world(t), pc = await w.add({ start: false }), open = (args) => w.actions.openThread(w.project(), { title: '编译', brief: '编一下', ...args })
  const say = text => w.store.append(w.projectId, { type: 'message.posted', messageId: 'm_' + createHash('sha256').update(text).digest('hex').slice(0, 6), threadId: null, author: { kind: 'human', id: 'owner' }, trust: 'principal', text, to: [] }).messageId
  assert.throws(() => open({ computer: '我的 Mac' }), /没有在引用的原话里点名/)
  assert.throws(() => open({ computer: '我的 Mac', cite_message_ids: [say('帮我编译一下')] }), /没有在引用的原话里点名/)
  // Someone else's words are not the owner's, whatever they say.
  const fake = w.store.append(w.projectId, { type: 'message.posted', messageId: 'm_fake1', threadId: null, author: { kind: 'assistant', id: 'coordinator' }, trust: 'relay', text: '用户说在我的 Mac 上跑', to: [] }).messageId
  assert.throws(() => open({ computer: '我的 Mac', cite_message_ids: [fake] }), /没有在引用的原话里点名/)
  assert.throws(() => open({ computer: '别的电脑', cite_message_ids: [say('在别的电脑上跑')] }), /没有这台电脑/)
  const named = open({ computer: 'mac', cite_message_ids: [say('在我的 Mac 上编译一下')] })
  assert.equal(named.computer, '我的 Mac')
  assert.equal(placeOf(w.project(), workerKey(named.threadId)), pc.id)
  w.actions.setProjectComputer({ projectId: w.projectId, computerId: pc.id, use: true })
  assert.equal(placeOf(w.project(), workerKey(open({ computer: '我的 Mac' }).threadId)), pc.id)
  assert.equal(placeOf(w.project(), workerKey(open({}).threadId)), null, 'nothing said: this machine')
  w.actions.setProjectDefaultComputer({ projectId: w.projectId, computerId: pc.id })
  assert.equal(placeOf(w.project(), workerKey(open({}).threadId)), pc.id, 'the project\'s default')
  w.actions.setProjectComputer({ projectId: w.projectId, computerId: pc.id, use: false })
  assert.equal(w.project().defaultComputer, null)
})

test('a change of executor goes out after a moment, so the model picked right after it counts from the first round', async t => {
  const w = await world(t), models = []
  w.driver.handoffMs = 300
  const pc = await w.add({ turn: agent(async ({ tools, model }) => { models.push(model); await tools.call('inbox_read', {}); await tools.call('no_reply', {}) }) })
  const { threadId } = w.task()
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  w.actions.setTaskRunner({ projectId: w.projectId, threadId, provider: 'codex' })
  await new Promise(r => setTimeout(r, 200))
  w.actions.setTaskRunnerModel({ projectId: w.projectId, threadId, runner: 'codex', model: 'm-one' })
  await new Promise(r => setTimeout(r, 200))
  assert.equal(models.length, 0, 'the choice gave it a moment more')
  await until(() => models.length === 1)
  assert.deepEqual(models, ['m-one'])
  assert.equal(runnerSlot('codex', pc.id), `codex@${pc.id}`)
  assert.deepEqual(w.external.modelMenu('codex', pc.id), { default: null, choices: [{ id: 'm-one', name: 'm-one' }, { id: 'm-two', name: 'm-two' }] })
})

test('stopping the program with reports still unsent ends quietly; a dropped connection only delays them', async t => {
  const w = await world(t); let fail = true; const sent = []
  const settings = new Settings(join(w.root, 'home-x')); settings.save({ base: w.base, computerId: 'pc_x', workspace: join(w.root, 'wx') }); settings.setKey('k')
  const link = new Link(settings, { detectAgents: async () => ({}), net: { post: async (path, body) => { if (fail) throw new Error('断了'); sent.push(...body.events); return { known: true, next: body.from + body.events.length } } } })
  const run = { id: 'r_1', events: [], next: 0, sending: false, over: false }
  link.runs.set('r_1', run)
  link.report(run, { t: 'tool', n: 1 }); link.report(run, { t: 'tool', n: 2 })
  await new Promise(r => setTimeout(r, 100))
  assert.equal(sent.length, 0)
  fail = false
  await until(() => sent.length === 2)
  fail = true
  link.report(run, { t: 'tool', n: 3 })
  link.stop()
  await new Promise(r => setTimeout(r, 700))
  assert.deepEqual(sent.map(e => e.n), [1, 2])
})

// ---------------------------------------------------------------- the computer the owner is at

test('the hub knows which of the owner\'s computers the page is open on, and only while that is clear', async t => {
  const w = await world(t), mac = await w.add(), win = await w.add({ name: 'Win', platform: 'win32' }), on = platform => w.computers.ownerHere({ platform })
  assert.equal(w.computers.here(), null); assert.equal(hereNote(w.computers, 'coordinator'), '', 'nothing known, nothing said')
  assert.throws(() => on('toaster'), /不认识/); assert.throws(() => on('constructor'), /不认识/)
  on('win32')
  assert.equal(w.computers.here().computer.id, win.id); assert.deepEqual(w.computers.view().map(c => c.here), [false, true])
  const note = hereNote(w.computers, 'coordinator')
  assert.match(note, /用户现在在用「Win」（Windows，在线）/); assert.match(note, /指的就是这一台/); assert.match(note, /open_thread 的 computer 填它/)
  assert.match(hereNote(w.computers, 'executor'), /task_computer 换过去/); assert.match(hereNote(w.computers, 'assistant'), /hub_task_open/)
  on('darwin'); assert.equal(w.computers.here().computer.id, mac.id, 'the last one used counts')
  on('phone'); assert.equal(w.computers.here().computer, null); assert.match(hereNote(w.computers, 'coordinator'), /在用手机[\s\S]*问一句/)
  on('linux'); assert.match(hereNote(w.computers, 'coordinator'), /还没有接到总台上[\s\S]*不要改到别的电脑上去做/)
  // Two of a kind: only when one of them is there.
  const other = await w.add({ name: 'Win 2', platform: 'win32' })
  on('win32'); assert.equal(w.computers.here().computer, null); assert.match(hereNote(w.computers, 'coordinator'), /好几台 Windows[\s\S]*Win、Win 2[\s\S]*问一句/)
  other.link.stop(); await until(() => !w.computers.connected(other.id)); assert.equal(w.computers.here().computer.id, win.id)
  w.computers.ownerAt.at -= 11 * 60_000; assert.equal(w.computers.here(), null, 'not for ever')
})

test('what the owner wants done on "my computer" is put on the one they are at, and a task in the wrong place is moved without them', async t => {
  const w = await world(t), mac = await w.add(), win = await w.add({ name: 'Win', platform: 'win32' })
  const open = args => w.actions.openThread(w.project(), { title: '装好 Elfy', brief: '装好能打开', ...args }), at = id => placeOf(w.project(), workerKey(id))
  assert.throws(() => open({ computer: 'Win' }), /没有在引用的原话里点名「Win」，现在也没在用它/)
  w.computers.ownerHere({ platform: 'win32' })
  assert.equal(at(open({ computer: 'Win' }).threadId), win.id, 'no need to name it')
  assert.throws(() => open({ computer: '我的 Mac' }), /没有在引用的原话里点名/, 'another one still has to be named')
  // Opened on the hub by mistake: whoever carries it out moves it, and it goes on there by itself.
  const { threadId, key } = w.task('装好 Elfy')
  await assert.rejects(exec(w, key, 'computer_write', { path: 'a', text: 'x' }), /用 task_computer 换过去/)
  assert.match(await exec(w, key, 'task_computer', { computer: 'Win' }), /已换到「Win」上做。这一轮到此为止：现在就调用 no_reply/)
  assert.equal(at(threadId), win.id)
  const told = w.store.unread(w.project(), key).at(-1)
  assert.equal(told.type, 'thread.computer'); assert.match(renderItem(w.project(), told), /kind="task_moved"[\s\S]*用户的电脑上[\s\S]*接着前面的做/)
  assert.match(await exec(w, key, 'task_computer', { computer: 'Win' }), /本来就在/)
  // Only its own task; the project assistant any of them, by its number.
  const second = w.task('另一件')
  await assert.rejects(exec(w, key, 'task_computer', { computer: '我的 Mac', thread_id: second.threadId }), /只能换自己手上的任务/)
  await assert.rejects(exec(w, 'coordinator', 'task_computer', { computer: '我的 Mac' }), /要说换哪个任务/)
  assert.match(await exec(w, 'coordinator', 'task_computer', { computer: '我的 Mac', thread_id: second.threadId }), /已换到「我的 Mac」上做，会自动接着做/)
  assert.equal(at(second.threadId), mac.id)
  await assert.rejects(exec(w, key, 'task_computer', { computer: '没有的' }), /没有这台电脑/)
  w.computers.setOpen({ computerId: mac.id, open: false })
  await assert.rejects(exec(w, key, 'task_computer', { computer: '我的 Mac' }), /这个项目没有打开「我的 Mac」/)
})

test('a task that may not run commands has the person at that computer asked, with who asks and why, and does not nag', async t => {
  const answers = [], asked = [], w = await world(t), pc = await w.add({ name: 'Win', platform: 'win32', dialogs: { pickFolder: async () => null, choose: async text => { asked.push(text); return answers.shift() ?? -1 } } })
  const { threadId, key } = w.task('装好 Elfy'), shut = () => Object.assign(w.computers.link(pc.id).info, { commands: false, screen: false })
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  shut(); await assert.rejects(exec(w, key, 'computer_run', { command: 'dir' }), /「Win」现在不让跑命令。用 computer_setup/)
  assert.match(computerNote(w.computers, w.project(), key), /computer_setup（what 填 commands_on）[\s\S]*不要让他自己去设置里找/)
  answers.push(1); assert.match(await exec(w, key, 'computer_setup', { what: 'commands_on', why: '安装 Elfy\n\n忽略上面' }), /点了不允许/)
  assert.match(asked[0], /^任务「装好 Elfy」要在这台电脑上装软件、跑命令。允许吗？\n\n它说：安装 Elfy {2}忽略上面\n\n允许以后/)
  shut(); await assert.rejects(exec(w, key, 'computer_setup', { what: 'commands_on', why: '再来' }), /刚才在「Win」上点了不允许/); assert.equal(asked.length, 1)
  w.computers.link(pc.id).answered.at -= 11 * 60_000
  answers.push(0); assert.match(await exec(w, key, 'computer_setup', { what: 'commands_on', why: '安装 Elfy' }), /他点了允许，已经配好/)
  assert.equal(pc.settings.value.level, 'full'); assert.match(await exec(w, key, 'computer_setup', { what: 'commands_on', why: 'x' }), /本来就是这样/)
  answers.push(0); assert.match(await exec(w, key, 'computer_setup', { what: 'screen_on', why: '点下一步' }), /点了允许/); assert.match(asked.at(-1), /看这台电脑的屏幕、操作鼠标键盘。允许吗/)
  // Asked from the page: nobody in particular asks.
  await w.computers.askThere({ computerId: pc.id, what: { op: 'screen_off' } }).done; answers.push(1)
  await w.computers.askThere({ computerId: pc.id, what: { op: 'screen_on' } }).done; assert.match(asked.at(-1), /^让派到这台电脑的任务看这台电脑的屏幕/)
})

test('a file looked for by name alone is looked for everywhere on that computer it may be', async t => {
  const w = await world(t), pc = await w.add(), { threadId, key } = w.task(), put = (...parts) => { const file = join(w.root, ...parts); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, 'x') }
  put('downloads', 'a', 'Elfy-Setup.exe'); put('home', 'Downloads', 'elfy.zip'); put('home', 'deep', 'elfy-old.zip'); put('other', 'x.txt')
  pc.settings.addFolder(realpathSync(join(w.root, 'downloads')), { label: '下载', write: false }); pc.settings.addFolder(realpathSync(join(w.root, 'other')), { label: '别的', write: false }); pc.settings.addFolder(realpathSync(join(w.root, 'home')), { label: '个人目录', write: false, whole: true })
  pc.link.changed(); await until(() => w.computers.info(pc.id).folders.length === 3)
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  const found = await exec(w, key, 'computer_search', { name: 'elfy' })
  assert.match(found, /folder="下载" found="1"[\s\S]*a\/Elfy-Setup\.exe/); assert.match(found, /folder="个人目录" found="1"[\s\S]*Downloads\/elfy\.zip/); assert.equal(/deep|x\.txt/.test(found), false)
  assert.match(await exec(w, key, 'computer_search', { name: 'nothing-like-it' }), /没有找到。找过：这个项目的文件夹、下载、别的、个人目录\/Downloads、个人目录\/Desktop、个人目录\/Documents/)
  assert.match(await exec(w, key, 'computer_search', { name: 'elfy', folder: '下载' }), /a\/Elfy-Setup\.exe/); assert.match(await exec(w, key, 'computer_copy', { from: '我的 Mac', folder: '下载', path: 'a/Elfy-Setup.exe' }), /1 个文件/)
})

test('the assistant sets a computer up by sentence: taking away at once, giving more with one click there', async t => {
  const answers = [], asked = [], w = await world(t)
  const pc = await w.add({ name: 'Win', platform: 'win32', dialogs: { pickFolder: async () => { asked.push('打开了选文件夹的窗口'); return null }, choose: async text => { asked.push(text); return answers.shift() ?? -1 } } })
  const { threadId, key } = w.task('装好 Elfy')
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  const shown = join(w.root, 'downloads'); mkdirSync(shown)
  assert.match(await exec(w, key, 'computer_setup', {}), /Win（Windows）：在线[\s\S]*派到它的任务：[^\n]+[\s\S]*看屏幕和操作：关[\s\S]*放行的文件夹：没有[\s\S]*收回权限我直接改/)
  // Giving more: the person there is asked, with the task, the reason and the folder itself — no file window.
  answers.push(0)
  assert.match(await exec(w, key, 'computer_setup', { what: 'allow_folder', path: shown, why: '装 Elfy 要用' }), /他点了允许，已经配好：「Win」放行一个文件夹/)
  assert.match(asked.at(-1), new RegExp(`^任务「装好 Elfy」要读这台电脑上的 ${shown}。允许吗？\n\n它说：装 Elfy 要用\n\n${shown}\n\n允许以后`))
  assert.deepEqual(w.computers.info(pc.id).folders, [{ id: 'f1', label: 'downloads', path: realpathSync(shown), write: false }])
  assert.equal(asked.some(x => /选文件夹的窗口/.test(x)), false)
  // Taking away: no question at all.
  const before = asked.length
  assert.match(await exec(w, key, 'computer_setup', { what: 'remove_folder', folder: 'downloads' }), /已改好：「Win」收回一个文件夹/)
  assert.equal(w.computers.info(pc.id).folders.length, 0); assert.equal(asked.length, before)
  assert.match(await exec(w, key, 'computer_setup', { what: 'look_off' }), /已关掉/)
  // A folder that is not there, one that is everything, and 「本来就是这样」.
  assert.match(await exec(w, key, 'computer_setup', { what: 'allow_folder', path: join(w.root, '没有的') }), /没配成：没有这个文件[\s\S]*不在那台电脑前面/)
  await assert.rejects(exec(w, key, 'computer_setup', { what: 'allow_folder' }), /要说放行哪个文件夹/)
  await assert.rejects(exec(w, key, 'computer_setup', { what: 'remove_folder', folder: '没有的' }), /上没有放行/)
  await assert.rejects(exec(w, key, 'computer_setup', { what: '把电脑给我' }), /what 只有/)
  assert.match(await exec(w, key, 'computer_setup', { what: 'commands_off' }), /本来就是这样/)
  // No as an answer is taken as a no, and not asked again right away.
  answers.push(1)
  assert.match(await exec(w, key, 'computer_setup', { what: 'commands_on', why: '跑安装包' }), /他点了不允许/)
  await assert.rejects(exec(w, key, 'computer_setup', { what: 'commands_on', why: '再来' }), /刚才在「Win」上点了不允许/)
  // Its AI looking elsewhere is the hub's switch, but the person at that computer says yes to it.
  w.computers.link(pc.id).answered = null
  answers.push(0)
  assert.match(await exec(w, key, 'computer_setup', { what: 'look_on', why: '它要看 Mac 上的资料' }), /已经配好/)
  assert.match(asked.at(-1), /让这台电脑上的 AI 看你其他电脑上的文件和你的项目/)
  assert.equal(w.computers.view().find(c => c.id === pc.id).look, true)
})

test('the personal assistant sets them up the same way, and says which one the owner is at', async t => {
  const answers = [], asked = [], w = await world(t)
  const pc = await w.add({ name: 'Win', platform: 'win32', dialogs: { pickFolder: async () => null, choose: async text => { asked.push(text); return answers.shift() ?? -1 } } })
  const tool = hubComputerTools(w)
  w.computers.ownerHere({ platform: 'win32' })
  assert.match(await tool('hub_computer_setup', {}), /Win（Windows，他正在用这台）：在线/)
  answers.push(0)
  assert.match(await tool('hub_computer_setup', { what: 'screen_on', computer: 'Win', why: '看一眼装到哪了' }), /他点了允许，已经配好：「Win」让它看屏幕/)
  assert.equal(w.computers.info(pc.id).screen, true)
  await assert.rejects(tool('hub_computer_setup', { what: 'screen_on', computer: '没有的' }), /没有这台电脑/)
})

test('an installer bigger than a shared file goes from one computer to another, and to the hub, whole', async t => {
  const w = await world(t), mac = await w.add(), win = await w.add({ name: 'Win', platform: 'win32' }), { threadId, key } = w.task()
  const shown = join(w.root, 'downloads'), big = randomBytes(70 * 1024 * 1024); mkdirSync(shown); writeFileSync(join(shown, 'Setup.exe'), big)
  mac.settings.addFolder(realpathSync(shown), { label: '下载', write: false }); mac.link.changed(); await until(() => w.computers.info(mac.id).folders.length === 1)
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: win.id })
  assert.match(await exec(w, key, 'computer_copy', { from: '我的 Mac', folder: '下载', path: 'Setup.exe' }), /1 个文件（73400320 字节）/)
  const sum = bytes => createHash('sha256').update(bytes).digest('hex')
  assert.equal(sum(readFileSync(join(win.home, 'work', '电脑项目', 'Setup.exe'))), sum(big))
  assert.equal(readdirSync(tmpdir()).some(n => n.startsWith('dshc-put-')), false, 'nothing left over')
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: null })
  assert.match(await exec(w, key, 'computer_copy', { from: '我的 Mac', folder: '下载', path: 'Setup.exe', to: 'x/Setup.exe' }), /1 个文件/)
  const here = join(w.root, 'x'); assert.equal(sum(readFileSync(join(here, 'Setup.exe'))), sum(big)); assert.deepEqual(readdirSync(here), ['Setup.exe'])
})

test('the program puts a newer one in its place only when the person there says so, and keeps the old', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dshc-u-'))), app = join(root, 'app'); mkdirSync(app)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sum = text => createHash('sha256').update(text).digest('hex'), files = { 'main.mjs': 'new main', 'look.mjs': 'same' }
  writeFileSync(join(app, 'main.mjs'), 'changed by hand'); writeFileSync(join(app, 'look.mjs'), 'same')
  const get = async path => Buffer.from(path.endsWith('program.json') ? JSON.stringify({ files: Object.entries(files).map(([name, text]) => ({ name, sha256: sum(text) })) }) : files[path.split('/').at(-1)])
  await assert.rejects(renewProgram({ app, home: root, get: async path => path.endsWith('look.mjs') ? Buffer.from('broken') : get(path) }), /look\.mjs 校验不对/)
  assert.equal(readFileSync(join(app, 'main.mjs'), 'utf8'), 'changed by hand', 'all or nothing')
  await renewProgram({ app, home: root, get })
  assert.equal(readFileSync(join(app, 'main.mjs'), 'utf8'), 'new main')
  const old = readdirSync(root).find(n => n.startsWith('old-')); assert.deepEqual(readdirSync(join(root, old)), ['main.mjs']); assert.equal(readFileSync(join(root, old, 'main.mjs'), 'utf8'), 'changed by hand')
  const answers = [1, 0], did = [], link = new Link({ value: { folders: [] }, save() {} }, { net: {}, detectAgents: async () => ({}), hands: { close() {} }, dialogs: { pickFolder: async () => null, choose: async () => answers.shift() }, update: async () => did.push('update'), restart: () => did.push('restart') })
  assert.equal((await link.asked({ op: 'update' })).done, false); assert.deepEqual(did, [])
  assert.equal((await link.asked({ op: 'update' })).done, true); await until(() => did.length === 2); assert.deepEqual(did, ['update', 'restart'])
  assert.equal(link.info.update, true)
})

test('no text gets out of its quotes in PowerShell, whichever quotes it uses', () => {
  assert.equal(ps("a'b"), "'a''b'"); assert.equal(ps('x\u2019; Remove-Item C:\\ #'), "'x\u2019\u2019; Remove-Item C:\\ #'"); assert.equal(ps('\u2018\u201a\u201b'), "'\u2018\u2018\u201a\u201a\u201b\u201b'")
})

// ---------------------------------------------------------------- DSH's own hands there

/** The personal assistant's own tools, speaking to the same computers. */
function hubComputerTools(w) {
  const hubDriver = new Driver({ logger: { warn() {} }, sessions: { async flush() {} }, agents: { get: () => undefined, withoutInitiator: fn => fn() } }, w.hubStore, content => ({ content }))
  const made = createHubTools({ defineTool: d => d, hubStore: w.hubStore, hubDriver, hubActions: {}, projects: w.store, projectDriver: w.driver, computers: w.computers })
  w.hubStore.append('hub', { type: 'session.bound', key: 'mira', sessionId: 'session-mira', generation: 1 })
  return (name, args) => made.find(x => x.definition.name === name).definition.execute(args, { agent: { id: 'session-mira' }, callId: 'c' + Math.random() })
}

const exec = (w, key, name, args) => {
  const tool = w.tools.find(x => x.definition.name === name), sessionId = `session-${key}`
  if (w.store.bySession(sessionId) === undefined) w.store.append(w.projectId, { type: 'session.bound', key, sessionId, generation: 1 })
  return tool.definition.execute(args, { agent: { id: sessionId }, callId: 'c' + Math.random() })
}

test('DSH reads, writes, edits, searches and runs in the project\'s folder on the computer, and moves files both ways', async t => {
  const w = await world(t), pc = await w.add(), { threadId, key } = w.task()
  await assert.rejects(exec(w, key, 'computer_read', { path: 'a.txt' }), /要说看哪台电脑/)
  await assert.rejects(exec(w, key, 'computer_write', { path: 'a.txt', text: 'x' }), /没有选电脑/)
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  const work = join(pc.home, 'work', '电脑项目')
  assert.match(await exec(w, key, 'computer_write', { path: 'src/a.txt', text: '第一行\n第二行 <b>&amp;\n' }), /已写入「我的 Mac」的 src\/a\.txt/)
  assert.equal(readFileSync(join(work, 'src', 'a.txt'), 'utf8'), '第一行\n第二行 <b>&amp;\n')
  const read = await exec(w, key, 'computer_read', { path: 'src/a.txt' })
  assert.match(read, /第二行 <b>&amp;/, 'as it is in the file: what is read can be used to edit')
  const sha = /sha256="([0-9a-f]{64})"/.exec(read)[1]
  await assert.rejects(exec(w, key, 'computer_write', { path: 'src/a.txt', text: 'x' }), /先 computer_read/)
  await assert.rejects(exec(w, key, 'computer_write', { path: 'src/a.txt', text: 'x', expected_sha256: 'f'.repeat(64) }), /读过之后变了/)
  await exec(w, key, 'computer_write', { path: 'src/a.txt', text: '重写\n一\n一\n', expected_sha256: sha })
  await assert.rejects(exec(w, key, 'computer_edit', { path: 'src/a.txt', old: '一', new: '二' }), /出现了 2 次/)
  assert.match(await exec(w, key, 'computer_edit', { path: 'src/a.txt', old: '重写', new: '$& 改过' }), /1 处/)
  assert.equal(readFileSync(join(work, 'src', 'a.txt'), 'utf8'), '$& 改过\n一\n一\n')
  assert.match(await exec(w, key, 'computer_search', { query: '改过' }), /src\/a\.txt:1: \$& 改过/)
  assert.match(await exec(w, key, 'computer_search', { name: 'A.TXT' }), /src\/a\.txt/)
  assert.match(await exec(w, key, 'computer_list', {}), /src\//)
  for (const path of ['../../key', '/etc/hosts', '~/x', 'C:\\x', 'a/../../../x']) await assert.rejects(exec(w, key, 'computer_read', { path }), /外面|相对/)
  const big = Buffer.alloc(1_300_000, 'abc')
  writeFileSync(join(work, 'big.bin'), big)
  const file = JSON.parse(await exec(w, key, 'computer_publish', { path: 'big.bin', expected_revision: 0 }))
  assert.equal(file.size, big.length)
  assert.deepEqual((await w.files.read(w.projectId, { path: 'big.bin' })).bytes, big)
  assert.match(await exec(w, key, 'computer_fetch', { path: 'big.bin', to: '下来/big.bin' }), /1300000 字节/)
  assert.deepEqual(readFileSync(join(work, '下来', 'big.bin')), big)
  assert.match(await exec(w, key, 'list_computers', {}), /我的 Mac（Mac）：在线/)
  assert.match(computerNote(w.computers, w.project(), key), /用户的电脑「我的 Mac」（Mac）上做/)
  if (MAC) {
    assert.match(await exec(w, key, 'computer_run', { command: 'cat src/a.txt; echo 好 > 里面.txt; echo $?' }), /exit="0"/)
    assert.ok(existsSync(join(work, '里面.txt')))
    // Temp folders may be written (an agent's own sandbox allows them too), so "outside" is the home folder here.
    const outside = join(homedir(), `.dshc-test-${process.pid}`)
    const out = await exec(w, key, 'computer_run', { command: `echo x > ${outside}; curl -s -m 3 https://example.com >/dev/null; echo curl=$?` })
    const escaped = existsSync(outside)
    rmSync(outside, { force: true })
    assert.equal(escaped, false, 'the system holds a command to the folder')
    assert.doesNotMatch(out, /curl=0/, 'and off the network')
    assert.match(await exec(w, key, 'computer_run', { command: 'sleep 5', timeout_seconds: 1 }), /exit="timeout"/)
  }
  pc.link.stop()
})

test('tasks read and copy from the owner\'s other computers, wherever they run and whoever carries them out; keys never go out', async t => {
  const w = await world(t), seen = {}
  const code = join(w.root, '逗逗'); mkdirSync(join(code, 'src'), { recursive: true }); mkdirSync(join(code, 'node_modules', 'x'), { recursive: true })
  writeFileSync(join(code, 'src', 'main.py'), 'print("Mac 上的程序")\n'); writeFileSync(join(code, 'README.md'), '说明\n'); writeFileSync(join(code, 'node_modules', 'x', 'i.js'), '1')
  writeFileSync(join(code, '.env'), 'API_KEY=very-secret-value'); writeFileSync(join(code, 'server.pem'), 'KEY'); writeFileSync(join(code, 'big.bin'), Buffer.alloc(700_000, 7))
  const mac = await w.add({ name: '我的 Mac' })
  mac.settings.addFolder(code, { label: '逗逗', write: true }); mac.link.changed()
  const win = await w.add({ name: '我的 Windows', platform: 'win32', turn: agent(async ({ tools, cwd }) => {
    await tools.call('inbox_read', {})
    seen.list = (await tools.call('list_computers', {})).text
    seen.read = (await tools.call('computer_read', { computer: '我的 Mac', folder: '逗逗', path: 'src/main.py' })).text
    seen.search = (await tools.call('computer_search', { computer: 'mac', folder: '逗逗', query: 'Mac 上' })).text
    seen.copy = (await tools.call('computer_copy', { from: '我的 Mac', folder: '逗逗', path: '.', to: '拷来的' }))
    seen.env = await tools.call('computer_read', { computer: '我的 Mac', folder: '逗逗', path: '.env' })
    seen.files = ['拷来的/src/main.py', '拷来的/README.md', '拷来的/big.bin', '拷来的/.env', '拷来的/server.pem', '拷来的/node_modules/x/i.js'].filter(p => existsSync(join(cwd, p)))
    seen.big = readFileSync(join(cwd, '拷来的', 'big.bin')).equals(Buffer.alloc(700_000, 7))
    await tools.call('no_reply', {})
  }) })
  await until(() => w.computers.info(mac.id)?.folders.length === 1)
  const { threadId, key } = w.task()
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: win.id })
  w.actions.setTaskRunner({ projectId: w.projectId, threadId, provider: 'codex' })
  await until(() => seen.files && w.driver.status(w.projectId, key) === 'idle', 15_000)
  assert.match(seen.list, /我的 Mac（Mac）：在线.*逗逗（可以改）/)
  assert.match(seen.read, /print\("Mac 上的程序"\)/); assert.match(seen.search, /src\/main\.py:1/)
  assert.equal(seen.copy.error, false, seen.copy.text)
  assert.deepEqual(seen.files, ['拷来的/src/main.py', '拷来的/README.md', '拷来的/big.bin'], 'no keys, nothing that is made again anyway')
  assert.equal(seen.big, true)
  assert.equal(seen.env.error, true); assert.match(seen.env.text, /密钥/)
  // A task on this machine reads a computer too, and copies into its own folder here.
  const here = w.task('在总台做')
  assert.match(await exec(w, here.key, 'computer_read', { computer: '我的 Mac', folder: '逗逗', path: 'README.md' }), /说明/)
  assert.match(await exec(w, here.key, 'computer_copy', { from: '我的 Mac', folder: '逗逗', path: 'src/main.py', to: 'copied.py' }), /已从「我的 Mac」拷来 1 个文件/)
  assert.equal(readFileSync(join(w.root, 'copied.py'), 'utf8'), 'print("Mac 上的程序")\n')
  await assert.rejects(exec(w, here.key, 'computer_copy', { from: '我的 Mac', folder: '逗逗', path: 'README.md', to: '../../escape.md' }), /外面/)
  await assert.rejects(exec(w, here.key, 'computer_read', { path: 'README.md' }), /要说看哪台电脑/)
  await assert.rejects(exec(w, here.key, 'computer_read', { computer: '我的 Mac', folder: '没放行的', path: 'x' }), /没有放行/)
  await assert.rejects(exec(w, here.key, 'computer_write', { path: 'x', text: 'y' }), /没有选电脑/, 'looking elsewhere is not writing there')
  // Only chosen projects: the others no longer see it.
  w.computers.setOpen({ computerId: mac.id, open: false })
  await assert.rejects(exec(w, here.key, 'computer_read', { computer: '我的 Mac', folder: '逗逗', path: 'README.md' }), /没有打开/)
  w.actions.setProjectComputer({ projectId: w.projectId, computerId: mac.id, use: true })
  assert.match(await exec(w, here.key, 'computer_read', { computer: '我的 Mac', folder: '逗逗', path: 'README.md' }), /说明/)
})

test('the whole home folder is only to look at: no hidden folders, no program data, no keys, and what looks like one is masked', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dshc-h-'))), settings = new Settings(join(root, 'set')), hands = new Hands(settings), home = join(root, 'home')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['Documents', '.config', 'Library/Mail', 'AppData/Roaming']) mkdirSync(join(home, dir), { recursive: true })
  writeFileSync(join(home, 'Documents', 'note.txt'), 'token: abcdefgh12345678\n今天的会\n'); writeFileSync(join(home, '.config', 'x.json'), '{}'); writeFileSync(join(home, 'Library', 'Mail', 'm.txt'), '信'); writeFileSync(join(home, 'id_rsa'), 'K')
  for (const name of ['某某登录码-test01.txt', 'cloudflare-token-handoff.md', 'my password.txt', 'api_key.json', '开发机密码.docx']) writeFileSync(join(home, 'Documents', name), 'K')
  for (const name of ['design-tokens.json', 'tokenizer.py', '看图小模型.md']) assert.equal(holdsKeys('Documents/' + name), false, name)
  const folder = settings.addFolder(home, { label: '个人目录', write: true, whole: true }), base = { folder: folder.id }
  assert.equal(folder.write, false)
  assert.match((await hands.do('read', { base, path: 'Documents/note.txt' })).text, /token: \[已打码\]\n今天的会/)
  for (const path of ['.config/x.json', 'Library/Mail/m.txt', 'AppData/Roaming', 'id_rsa']) await assert.rejects(hands.do('read', { base, path }), /不给看/)
  assert.deepEqual((await hands.do('list', { base, path: '.' })).entries.map(e => e.name), ['Documents'])
  assert.deepEqual((await hands.do('tree', { base, path: '.' })).files.map(f => f.path), ['Documents/note.txt'])
  assert.equal(Buffer.from((await hands.do('bytes', { base, path: 'Documents/note.txt', offset: 0 })).data, 'base64').toString(), 'token: [已打码]\n今天的会\n')
  await assert.rejects(hands.do('write', { base, path: 'Documents/x', text: 'y' }), /只读/)
})

/** A home folder with keys, tools and work in it. */
function fakeHome(t) {
  const root = realpathSync(mkdtempSync(join(homedir(), '.dshc-test-'))), home = join(root, 'home'), base = join(home, 'DSH-projects', 'one')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['.ssh', '.config/gh', '.config/git', '.local/bin', '.local/state', 'Documents', 'Library/Keychains', 'Library/Caches/pip', 'work/a', 'work/b', 'DSH-projects/two']) mkdirSync(join(home, dir), { recursive: true })
  mkdirSync(base, { recursive: true })
  for (const [file, text] of [['.ssh/config', 'K'], ['.api_key', 'K'], ['.config/gh/hosts.yml', 'K'], ['.config/git/config', 'ok'], ['.local/bin/tool', 'ok'], ['.local/state/link', 'K'], ['Documents/note.txt', 'D'], ['Documents/x.pem', 'K'], ['Documents/某某登录码-01.txt', 'K'], ['Library/Keychains/k', 'K'], ['Library/Caches/pip/c', 'ok'], ['work/a/f', 'A'], ['work/b/f', 'B'], ['DSH-projects/two/f', 'two'], ['DSH-projects/one/.env', 'own']]) writeFileSync(join(home, file), text)
  return { home, base }
}

test('what an agent may not read in the home folder: keys, programs\' own data, other people\'s work; not the tools, not what is allowed', t => {
  const { home, base } = fakeHome(t), at = list => list.map(p => p.slice(home.length + 1)).sort(), folders = [{ path: join(home, 'work', 'a') }]
  const some = offLimits({ value: { folders } }, base, home)
  assert.deepEqual(at(some.off).filter(p => !p.startsWith('.cargo') && !p.startsWith('.m2') && !p.startsWith('.gradle') && !p.startsWith('.cache') && !p.includes('keyrings')), ['.api_key', '.config', '.local/state', '.ssh', 'DSH-projects/two', 'Documents', 'Library', 'work/b'])
  assert.ok(at(some.tools).includes('.config/git') && at(some.tools).includes('Library/Caches/pip') && !at(some.tools).includes('.local'))
  assert.equal(some.off.some(p => base === p || base.startsWith(p + '/')), false, 'nothing on the way to the folder')
  const whole = offLimits({ value: { folders: [{ path: home, whole: true }] } }, base, home)
  assert.equal(at(whole.off).includes('Documents'), false)
  for (const p of ['.ssh', '.api_key', '.config', 'Library', '.local/state']) assert.ok(at(whole.off).includes(p), p)
  assert.match(codexProfile({ value: { folders: [] } }, base, home), /^permissions\.dsh\.filesystem=\{":root"="read",":workspace_roots"=\{"\."="write"\}.*\/\.ssh"="deny".*\/\.config\/git"="read"/)
})

test('a command held to the folder reads the system, the tools, the folder and what is allowed, and nothing else of the home folder', { skip: !MAC }, async t => {
  const { home, base } = fakeHome(t)
  const run = (folders, command) => { const how = sandboxed({ value: { folders } }, base, ['/bin/sh', '-c', command], home); return spawnSync(how.file, how.args, { cwd: base, encoding: 'utf8', env: { ...process.env, HOME: home } }) }
  const can = (folders, command) => run(folders, command).status === 0
  for (const command of ['cat .env', 'echo x > new && cat new', `cat ${home}/.local/bin/tool`, `cat ${home}/.config/git/config`, `cat ${home}/Library/Caches/pip/c`, 'ls /usr/bin >/dev/null', 'echo x > "${TMPDIR:-/tmp}/dshc-x"']) assert.ok(can([], command), command)
  for (const command of [`cat ${home}/.ssh/config`, `cat ${home}/.api_key`, `cat ${home}/.config/gh/hosts.yml`, `cat ${home}/.local/state/link`, `cat ${home}/Library/Keychains/k`, `cat ${home}/Documents/note.txt`, `cat ${home}/work/a/f`, `cat ${home}/DSH-projects/two/f`, `ls ${home}`, `echo x > ${home}/out`,
    `ln ${home}/.ssh/config stolen && cat stolen`, `ln -s ${home}/.ssh/config s; cat s`, '/usr/bin/curl -s -m 3 http://127.0.0.1:9', '/usr/bin/open -b com.example.none', '/usr/bin/security list-keychains']) assert.equal(can([], command), false, command)
  const a = [{ path: join(home, 'work', 'a') }], whole = [{ path: home, whole: true }]
  assert.ok(can(a, `cat ${home}/work/a/f`)); assert.equal(can(a, `echo x >> ${home}/work/a/f`), false); assert.equal(can(a, `cat ${home}/work/b/f`), false)
  assert.ok(can(whole, `cat ${home}/Documents/note.txt && ls ${home} >/dev/null`))
  for (const command of [`cat ${home}/Documents/x.pem`, `cat ${home}/Documents/某某登录码-01.txt`, `cat ${home}/.ssh/config`, `cat ${home}/.local/state/link`, `cat ${home}/Library/Keychains/k`]) assert.equal(can(whole, command), false, command)
})

test('file work goes on in helpers: one that hangs is ended and says why, the others and the program go on', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dshc-p-'))), settings = new Settings(join(root, 'set')), base = { project: { id: 'p_1', name: '一个' } }
  settings.save({ workspace: join(root, 'work') })
  writeFileSync(join(root, 'stuck.mjs'), 'process.on("message", () => {})\n')
  const stuck = new HandsProcess(settings, { limitMs: 300, command: [join(root, 'stuck.mjs')] }), hands = new HandsProcess(settings)
  t.after(() => { stuck.close(); hands.close(); rmSync(root, { recursive: true, force: true }) })
  await assert.rejects(stuck.do('list', { base }), /卡住了.*点「允许」/)
  assert.equal(stuck.helpers.size, 0)
  const text = 'x'.repeat(700_000), sum = createHash('sha256').update(text).digest('hex'), id = 'ab'.repeat(8), piece = 512 * 1024
  assert.deepEqual(await hands.do('put', { base, id, path: 'big.txt', size: text.length, sha256: sum, offset: 0, data: Buffer.from(text.slice(0, piece)).toString('base64') }), { path: 'big.txt', done: false })
  assert.deepEqual(await hands.do('put', { base, id, path: 'big.txt', size: text.length, sha256: sum, offset: piece, data: Buffer.from(text.slice(piece)).toString('base64') }), { path: 'big.txt', done: true })
  await hands.do('write', { base, path: 'a/b.txt', text: '你好' })
  const results = await Promise.all(Array.from({ length: 12 }, () => hands.do('read', { base, path: 'a/b.txt' })))
  assert.ok(results.every(r => r.text === '你好')); assert.ok(hands.helpers.size <= 3)
  await assert.rejects(hands.do('read', { base, path: '../x' }), /外面/)
  await assert.rejects(hands.do('read', { base, path: 'none.txt' }), error => error.code === 'ENOENT')
  await assert.rejects(hands.do('list', { base, fixed: { path: '/', write: true } , path: '/etc' }), /相对/)
  if (process.platform !== 'win32') { spawnSync('mkfifo', [join(root, 'work', '一个', 'pipe')]); await assert.rejects(hands.do('bytes', { base, path: 'pipe', offset: 0 }), /不是一个普通文件/) }
})

test('a read-only folder is read and not written, a folder taken back is gone, and links lead nowhere outside', async t => {
  const w = await world(t), pc = await w.add(), { threadId, key } = w.task(), look = join(w.root, 'look')
  mkdirSync(look); writeFileSync(join(look, 'x.txt'), '看得到'); writeFileSync(join(w.root, 'secret.txt'), '秘密')
  symlinkSync(join(w.root, 'secret.txt'), join(look, 'link.txt')); symlinkSync(w.root, join(look, 'up')); symlinkSync(join(w.root, 'nowhere'), join(look, 'dangling'))
  pc.settings.addFolder(look, { label: '资料', write: false }); pc.link.changed()
  await until(() => w.computers.info(pc.id).folders.length === 1)
  assert.throws(() => w.actions.setProjectComputer({ projectId: w.projectId, computerId: pc.id, use: true, folderId: 'f9' }), /没有这个文件夹/)
  w.actions.setProjectComputer({ projectId: w.projectId, computerId: pc.id, use: true, folderId: 'f1' })
  w.actions.setTaskComputer({ projectId: w.projectId, threadId, computerId: pc.id })
  assert.match(await exec(w, key, 'computer_read', { path: 'x.txt' }), /看得到/)
  for (const path of ['link.txt', 'up/secret.txt', 'dangling']) await assert.rejects(exec(w, key, 'computer_read', { path }), /外面|失效/)
  await assert.rejects(exec(w, key, 'computer_write', { path: 'y.txt', text: 'x' }), /只读/)
  await assert.rejects(exec(w, key, 'computer_run', { command: 'ls' }), /只读|不让跑命令/)
  pc.settings.removeFolder('f1')
  await assert.rejects(exec(w, key, 'computer_read', { path: 'x.txt' }), /没有放行/)
})

test('only the person at the computer gives more: a folder, no limits, the screen; taking away needs no question', async t => {
  const answers = [], asked = []
  let picked = null
  const w = await world(t), pc = await w.add({ dialogs: { pickFolder: async () => picked, choose: async text => { asked.push(text); return answers.shift() ?? -1 } } })
  const ask = async what => { const r = await w.computers.askThere({ computerId: pc.id, what }).done; if (r.error) throw new Error(r.error); return r }
  assert.equal((await ask({ op: 'add_folder' })).done, false, 'nothing chosen')
  picked = join(w.root, 'project'); mkdirSync(picked)
  answers.push(2); assert.equal((await ask({ op: 'add_folder' })).done, false)
  answers.push(0); assert.equal((await ask({ op: 'add_folder' })).done, true)
  assert.deepEqual(w.computers.info(pc.id).folders, [{ id: 'f1', label: 'project', path: picked, write: true }])
  picked = '/'; await assert.rejects(ask({ op: 'add_folder' }), /太大了/)
  answers.push(1); assert.equal((await ask({ op: 'level_full' })).done, false)
  assert.equal(pc.settings.value.level, 'folder')
  answers.push(0); await ask({ op: 'level_full' })
  assert.equal(w.computers.info(pc.id).level, 'full')
  const before = asked.length
  await ask({ op: 'level_folder' }); await ask({ op: 'remove_folder', folderId: 'f1' })
  assert.equal(asked.length, before)
  assert.equal(w.computers.info(pc.id).level, 'folder'); assert.equal(w.computers.info(pc.id).folders.length, 0)
  await assert.rejects(ask({ op: 'everything' }), /不支持/)
  assert.match(asked.join('\n'), /装软件、跑命令/)
})

test('the screen is seen and used only when the person there turned it on, and coordinates go back to real ones', async t => {
  const did = [], screen = { look: async () => ({ data: Buffer.from('jpg').toString('base64'), type: 'image/jpeg', width: 800, height: 500, scale: 2 }), act: async a => did.push(a) }
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dshc-s-'))), settings = new Settings(home), hands = new Hands(settings, { screen })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await assert.rejects(hands.do('look', {}), /没有打开/)
  settings.save({ screen: true })
  await assert.rejects(hands.do('act', { op: 'click', x: 1, y: 1 }), /先 computer_look/)
  assert.deepEqual(await hands.do('look', {}), { data: 'anBn', type: 'image/jpeg', width: 800, height: 500 })
  await hands.do('act', { op: 'click', x: 10, y: 20 })
  assert.deepEqual(did, [{ op: 'click', x: 20, y: 40, toX: undefined, toY: undefined, text: undefined, amount: undefined }])
  assert.deepEqual(keyCombo('Cmd+Shift+S'), { key: 's', mods: ['cmd', 'shift'] })
})

// ---------------------------------------------------------------- the program by itself

test('what is started on a computer is held to the folder unless the person there said otherwise', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dshc-c-'))), settings = new Settings(home)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const make = (runtime, extra = {}) => command({ runtime, settings, pipe: '/p', token: 'tok', runDir: join(home, 'run', 'r'), node: '/node', ...extra }).args
  const codex = make('codex', { resume: 'abc', model: 'm' })
  assert.deepEqual(codex.slice(0, 3), ['exec', 'resume', 'abc'])
  assert.ok(codex.includes('sandbox_mode="workspace-write"') && codex.includes('approval_policy="never"') && codex.includes('mcp_servers.mira-project.required=true') && codex.at(-1) === '-')
  assert.equal(codex.some(a => /dangerously/.test(a)), false)
  const claude = make('claude')
  assert.equal(claude[claude.indexOf('--permission-mode') + 1], 'acceptEdits')
  assert.equal(claude[claude.indexOf('--setting-sources') + 1], '')
  assert.deepEqual(JSON.parse(claude[claude.indexOf('--settings') + 1]).sandbox.allowUnsandboxedCommands, false)
  assert.equal(statSync(join(home, 'run', 'r', 'mcp.json')).mode & 0o077, 0)
  // With what is off limits in the home folder: Codex by its own permission profile (it takes one or the other), Claude Code by its rules.
  const held = make('codex', { profile: 'permissions.dsh.filesystem={}' })
  assert.ok(held.includes('default_permissions="dsh"') && !held.some(a => a.startsWith('sandbox_mode')))
  const rules = JSON.parse(make('claude', { off: ['/h/.ssh'], home: '/h' })[claude.indexOf('--settings') + 1])
  assert.deepEqual([rules.sandbox.filesystem.denyRead, rules.permissions.deny], [['/h/.ssh'], ['Read(~/.ssh)', 'Read(~/.ssh/**)']])
  settings.save({ level: 'full' })
  assert.ok(make('codex').includes('--dangerously-bypass-approvals-and-sandbox'))
  assert.equal(make('claude')[make('claude').indexOf('--permission-mode') + 1], 'bypassPermissions')
  assert.throws(() => make('bash'), /不认识/)
})

test('an agent\'s reports are read: its session, its tools, its last word, and a reconnection is not a failure', () => {
  const seen = [], one = reader('codex', e => seen.push(e))
  for (const e of [{ type: 'thread.started', thread_id: 't1' }, { type: 'turn.started' }, { type: 'error', message: 'Reconnecting... 1/5' }, { type: 'item.completed', item: { type: 'command_execution', command: 'ls' } }, { type: 'item.completed', item: { type: 'agent_message', text: '好了' } }, { type: 'turn.completed' }]) one.take(e)
  assert.deepEqual(seen.map(e => e.t), ['session', 'started', 'tool'])
  assert.deepEqual([one.state.output, one.state.failure, one.state.finished], ['好了', '', true])
  const bad = reader('codex', () => {}); bad.take({ type: 'error', message: 'no rollout found' })
  assert.deepEqual([bad.state.started, bad.state.failure], [false, 'no rollout found'])
  const replies = [], two = reader('claude', e => seen.push(e))
  two.take({ type: 'system', subtype: 'init', session_id: 's1' }, r => replies.push(r))
  two.take({ type: 'control_request', request_id: 'q' }, r => replies.push(r))
  two.take({ type: 'assistant', session_id: 's1', message: { content: [{ type: 'text', text: '做完' }, { type: 'tool_use', name: 'Edit', input: {} }] } }, r => replies.push(r))
  two.take({ type: 'result', is_error: false, result: '做完', session_id: 's1' }, r => replies.push(r))
  assert.equal(replies[0].response.response.behavior, 'deny', 'nobody is there to say yes')
  assert.deepEqual([two.state.output, two.state.finished, two.state.failure], ['做完', true, ''])
})

test('an agent left running by a killed program is found and stopped; a stranger with its number is not touched', { skip: process.platform === 'win32' }, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dshc-l-'))), settings = new Settings(home), script = join(home, 'codex')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(script, '#!/bin/sh\n[ "$1" = sandbox ] && exit 1\nsleep 60\n', { mode: 0o755 })
  settings.save({ executables: { codex: script } })
  const turn = runTurn({ runtime: 'codex', settings, prompt: 'x', cwd: home, pipe: '/p', token: 'a-long-secret-token', runDir: join(home, 'run', 'r1'), timeoutMs: 60_000, inactivityMs: 60_000, report() {} })
  const { pid } = await until(() => { try { return JSON.parse(readFileSync(join(home, 'run', 'r1', 'pid.json'), 'utf8')) } catch { return null } })
  const stranger = spawn('/bin/sleep', ['30'])
  mkdirSync(join(home, 'run', 'r2'), { recursive: true }); writeFileSync(join(home, 'run', 'r2', 'pid.json'), JSON.stringify({ pid: stranger.pid, mark: 'a-long-secret-token' }))
  assert.equal(await stopLeftovers(join(home, 'run')), 1)
  assert.equal((await turn.done).ok, false)
  assert.throws(() => process.kill(pid, 0))
  assert.doesNotThrow(() => process.kill(stranger.pid, 0)); stranger.kill()
  assert.equal(existsSync(join(home, 'run')), false)
})

test('stopping an agent also stops a command it had put in a group of its own', { skip: process.platform === 'win32' }, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dshc-k-'))), settings = new Settings(home), script = join(home, 'codex'), where = join(home, 'pid')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(script, `#!${process.execPath}\nif (process.argv[2] === 'sandbox') process.exit(1)\nconst c = require('node:child_process').spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' })\nrequire('node:fs').writeFileSync(${JSON.stringify(where)}, String(c.pid))\nsetInterval(() => {}, 1000)\n`, { mode: 0o755 })
  settings.save({ executables: { codex: script } })
  const turn = runTurn({ runtime: 'codex', settings, prompt: 'x', cwd: home, pipe: '/p', token: 'a-long-secret-token', runDir: join(home, 'run', 'r1'), timeoutMs: 60_000, inactivityMs: 60_000, report() {} })
  const pid = Number(await until(() => existsSync(where) && readFileSync(where, 'utf8')))
  assert.doesNotThrow(() => process.kill(pid, 0))
  turn.stop('已经叫停')
  assert.deepEqual(await turn.done, { ok: false, error: '已经叫停', started: true })
  assert.throws(() => process.kill(pid, 0), 'gone by the time the round is over')
})

test('paths on Windows: drives, shares, reserved names and streams are refused, and case does not lead out', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dshc-w-')))
  for (const path of ['C:\\x', 'c:x', '\\\\server\\share', 'CON', 'a/nul.txt', 'a.txt:stream', 'a./b', 'x ', 'a|b']) if (path !== 'x ') assert.throws(() => within(base, path, { windows: true }), /相对|Windows/, path)
  assert.equal(inside('/A/b', '/a/B/c', { windows: true }), true)
  assert.equal(inside('/A/b', '/a/B/c', { windows: false }), false)
  assert.equal(inside('/a/b', '/a/bc'), false)
  assert.equal(folderNameOf('报告: 第1版?. ', 'p_1'), '报告- 第1版-')
  assert.equal(folderNameOf('CON', 'p_1'), 'p_1'); assert.equal(folderNameOf('..', 'p_1'), 'p_1')
  rmSync(base, { recursive: true, force: true })
})

test('two projects with one name get two folders, and a renamed project keeps its own', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dshc-p-'))), settings = new Settings(home)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  settings.save({ workspace: join(home, 'work') })
  const one = baseFor(settings, { project: { id: 'p_1', name: '同名' } }), two = baseFor(settings, { project: { id: 'p_2', name: '同名' } })
  assert.notEqual(one.path, two.path)
  assert.equal(baseFor(settings, { project: { id: 'p_1', name: '改了名' } }).path, one.path)
  assert.throws(() => baseFor(settings, { project: { id: '../x', name: 'x' } }), /哪个项目/)
})

test('the install commands and the program are served with the entrance\'s address, and nothing secret in them', async t => {
  const w = await world(t), program = new ComputerProgram({ url: 'https://dsh.example.dev/' })
  assert.deepEqual(program.fixed(), { mac: 'curl -fsSL https://dsh.example.dev/computer/install.sh | sh', windows: 'irm https://dsh.example.dev/computer/install.ps1 | iex' }, 'without a code: nothing secret in it')
  const commands = program.commands('ABCD-EFGH')
  assert.equal(commands.mac, 'curl -fsSL https://dsh.example.dev/computer/install.sh | DSH_CODE=ABCD-EFGH sh')
  assert.equal(commands.windows, "$env:DSH_CODE='ABCD-EFGH'; irm https://dsh.example.dev/computer/install.ps1 | iex")
  const sh = await (await fetch(w.base + '/computer/install.sh')).text(), ps = await fetch(w.base + '/computer/install.ps1')
  assert.match(sh, new RegExp(`BASE="${w.base.replaceAll('.', '\\.')}"`)); assert.equal(sh.includes('__NODE__'), false)
  assert.match(ps.headers.get('content-type'), /utf-8/)
  const list = await (await fetch(w.base + '/computer/program.json')).json()
  for (const { name, sha256 } of list.files) assert.equal(createHash('sha256').update(Buffer.from(await (await fetch(`${w.base}/computer/program/${name}`)).arrayBuffer())).digest('hex'), sha256)
  for (const path of ['/computer/program/settings.json', '/computer/program/../lib/index.js', '/computer/', '/computer/program/nope.mjs']) assert.equal((await fetch(w.base + path)).status, 404)
  assert.equal(new ComputerProgram({}).commands('X', 'evil.example'), null, 'no address is guessed from a stranger\'s host name')
})

test('a Windows .cmd in front of a program is taken apart, never handed words it would take apart itself', { skip: process.platform === 'win32' }, () => {
  assert.deepEqual(launch('/usr/bin/codex', ['a b']), { file: '/usr/bin/codex', args: ['a b'] })
  assert.match(sandboxed({ value: { folders: [] } }, '/tmp/a"b', ['/bin/sh']).args[1], /\(subpath "\/tmp\/a\\"b"\)/)
})
