// Owner 2026-11-23: a task conversation should know its project the way a Claude Projects thread does: read the project
// chat and project memory, have its plain-text answers recorded, talk to a task it depends on, and know what to do on a clash.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectStore, COORDINATOR, MIRA, workerKey } from '../lib/store.js'
import { Driver } from '../lib/driver.js'
import { Actions } from '../lib/actions.js'
import { createTools, visibleTo } from '../lib/tools.js'
import { rolePrompt, wakeText, cadenceLine, continuityNotice } from '../lib/protocol.js'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mira-context-'));t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ctx = { logger: { warn() {} }, agents: { withoutInitiator: fn => fn(), get: () => undefined }, sessions: { flush: async () => true }, get: () => undefined }
  const store = new ProjectStore(dir, ctx.logger);store.load()
  const driver = new Driver(ctx, store, content => ({ content }))
  const actions = new Actions(store, driver)
  const tools = createTools({ defineTool: d => d, store, driver, actions })
  const projectId = store.createProject({ name: '发布会', cwd: dir }).projectId
  const project = () => store.get(projectId)
  const a = actions.openThread(project(), { title: '写邀请函', brief: '写一封邀请函' }).threadId
  const b = actions.openThread(project(), { title: '做海报', brief: '做一张海报' }).threadId
  for (const [key, sessionId] of [[COORDINATOR, 's-coord'], [workerKey(a), 's-a'], [workerKey(b), 's-b'], [MIRA, 's-mira']]) store.append(projectId, { type: 'session.bound', key, sessionId, assignee: key })
  const call = (sessionId, name, args = {}) => {
    const tool = tools.find(x => x.definition.name === name)
    assert.ok(tool, `no tool ${name}`)
    assert.ok(visibleTo(store, tool.role)({ agent: { id: sessionId } }), `${name} is not offered to ${sessionId}`)
    return tool.definition.execute(args, { agent: { id: sessionId }, concludeTurn() {} })
  }
  const sees = (sessionId, name) => visibleTo(store, tools.find(x => x.definition.name === name).role)({ agent: { id: sessionId } })
  return { store, actions, tools, projectId, project, a, b, call, sees }
}

test('a task is offered the project chat, project memory and other tasks; the memory assistant still relays nothing', t => {
  const f = setup(t)
  for (const name of ['read_project_chat', 'memory_read', 'message_thread', 'list_threads', 'read_thread']) assert.ok(f.sees('s-a', name), `task · ${name}`)
  assert.ok(f.sees('s-coord', 'memory_read') && f.sees('s-coord', 'message_thread'))
  assert.ok(!f.sees('s-coord', 'read_project_chat'), 'the project chat is the project assistant\'s own conversation')
  assert.ok(!f.sees('s-mira', 'message_thread'), 'the memory assistant watches; it does not pass words on')
})

test('read_project_chat shows the owner\'s and the project assistant\'s words, never a task\'s', async t => {
  const f = setup(t)
  assert.match(await f.call('s-a', 'read_project_chat'), /开了任务/, 'opening a task leaves a line in the project chat')
  f.actions.mirrorNativeChat({ projectId: f.projectId, text: '邀请函和海报都用深蓝色' })
  f.actions.mirrorAssistantText({ projectId: f.projectId, text: '好，两个任务都按深蓝色做。' })
  f.actions.mirrorNativeMessage({ projectId: f.projectId, threadId: f.b, text: '海报要竖版' })
  const chat = await f.call('s-a', 'read_project_chat')
  assert.match(chat, /邀请函和海报都用深蓝色/)
  assert.match(chat, /trust="principal"/)
  assert.match(chat, /两个任务都按深蓝色做/)
  assert.doesNotMatch(chat, /海报要竖版/, 'words typed inside another task belong to that task')
})

test('an executor\'s plain-text answer is recorded in its task, other tasks can read it, and it is counted once', async t => {
  const f = setup(t)
  f.actions.mirrorNativeMessage({ projectId: f.projectId, threadId: f.a, text: '做到哪了？' })
  f.actions.mirrorWorkerText({ projectId: f.projectId, threadId: f.a, text: '初稿写完了，在改称呼。' })
  const said = f.project().events.filter(e => e.type === 'message.posted' && e.threadId === f.a)
  assert.equal(said.at(-1).author.kind, 'assistant')
  assert.deepEqual(said.at(-1).to, [], 'already shown in the task: nobody is woken')
  assert.match(await f.call('s-b', 'read_thread', { thread_id: f.a }), /初稿写完了，在改称呼/)
  assert.match(cadenceLine(f.project(), workerKey(f.a)), /你发了 1 条消息/)
  assert.equal(f.actions.mirrorWorkerText({ projectId: f.projectId, threadId: 't_none', text: 'x' }), null)
})

test('a task can message a task it depends on; the wake names that task, not the project chat', async t => {
  const f = setup(t)
  await f.call('s-a', 'message_thread', { thread_id: f.b, text: '邀请函要引用海报的主标题，定了告诉我。' })
  const relay = f.project().events.findLast(e => e.type === 'relay.sent')
  assert.equal(relay.fromThreadId, f.a)
  assert.deepEqual(relay.to, [workerKey(f.b)])
  const wake = wakeText(f.project(), workerKey(f.b), [relay], 'relay')
  assert.match(wake, /线程「写邀请函」：1 条（转达）/)
  assert.doesNotMatch(wake, /群聊/)
  await assert.rejects(f.call('s-a', 'message_thread', { thread_id: f.a, text: '自言自语' }), /你自己的线程/)
})

test('the executor prompt carries the project context and what to do on a clash, by work folder', t => {
  const f = setup(t)
  const prompt = rolePrompt(f.project(), workerKey(f.a))
  assert.match(prompt, /先 read_project_chat 看他在项目对话里说过什么，memory_read 看项目记忆/)
  assert.match(prompt, /只有你的工作依赖它的产出、或它依赖你的产出时，才用 message_thread 直接找它/)
  assert.match(prompt, /他在这个任务里说的比项目说明优先，后说的比先说的优先/)
  assert.match(prompt, /不覆盖、不删它的结果/)
  assert.match(prompt, /共享文件写入被拒（版本已变化）/)
  assert.match(prompt, /任务共用一个工作文件夹/, 'no own branch: the shared-folder rule')
  assert.match(prompt, /读取用 inbox_read、read_thread、list_threads、read_project_chat、memory_read/)
  f.store.append(f.projectId, { type: 'thread.workspace.ready', threadId: f.a, workspace: { status: 'ready', cwd: '/w/a', branch: 'b', baseCommit: 'c', path: '/w/a' } })
  assert.match(rolePrompt(f.project(), workerKey(f.a)), /你的改动在自己的分支上，和别的任务不会互相覆盖/)
  assert.match(rolePrompt(f.project(), COORDINATOR), /读取用 inbox_read、list_threads、read_thread、memory_read/)
  assert.match(continuityNotice(f.project(), workerKey(f.a)), /read_project_chat 和 memory_read/)
})
