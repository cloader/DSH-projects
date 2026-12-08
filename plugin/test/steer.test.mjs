/**
 * The owner spoke while the one they spoke to was already in the middle of a round. Measured on the live instance
 * 2026-12-04: a third of their messages arrived like that and waited for the whole round (p90 over four minutes).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectStore, workerKey } from '../lib/store.js'
import { Driver } from '../lib/driver.js'

/** A project with one assistant whose session is whatever `status` says, and which records what is handed to it. */
function world(t, { status = 'running' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mira-steer-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new ProjectStore(root, { warn() {} }); store.load()
  const project = store.get(store.createProject({ name: '插话' }).projectId)
  const got = []
  const agent = { id: 'session-c', session: { id: 'session-c' }, status, followup(m) { got.push(m.content[0].text) }, async whenIdle() {} }
  const driver = new Driver({ logger: { warn() {} }, sessions: { async flush() {} }, agents: { get: id => id === 'session-c' ? agent : undefined, withoutInitiator: fn => fn() } }, store, content => ({ content }))
  store.append(project.id, { type: 'session.bound', key: 'coordinator', sessionId: 'session-c', generation: 1 })
  const say = text => store.append(project.id, { type: 'message.posted', messageId: 'm_' + got.length + text.length, threadId: null, author: { kind: 'human', id: 'owner' }, trust: 'principal', text, to: ['coordinator'] })
  return { root, store, project, driver, agent, got, say }
}

test('words said mid-round go into that round, and no second round is woken for them', t => {
  const w = world(t)
  // The round that is running, as the driver tracks it.
  w.driver.turns.set('session-c', { projectId: w.project.id, key: 'coordinator', platform: false, replied: false, readThrough: 0 })
  w.driver.slots.set(`${w.project.id}|coordinator`, { timer: null, running: true, again: false, wokenThrough: 0 })
  const said = w.say('先别弄那个了，装 Elfy')
  w.driver.deliver(said, 'message')
  assert.equal(w.got.length, 1)
  assert.match(w.got[0], /reason="steer"/); assert.match(w.got[0], /用户在你做事的中途说：\n先别弄那个了，装 Elfy/)
  assert.match(w.got[0], /要你停下或改做别的，就按新的来/)
  const turn = w.driver.turns.get('session-c'), slot = w.driver.slots.get(`${w.project.id}|coordinator`)
  assert.equal(turn.steered, said.seq); assert.equal(slot.wokenThrough, said.seq, 'that round carries them: no second one for the same words')
  assert.equal(slot.again, true, 'the loop still looks again, and finds nothing new')
})

test('what is not the owner speaking, and a round carried out elsewhere, are left to wait as before', t => {
  const w = world(t)
  w.driver.turns.set('session-c', { projectId: w.project.id, key: 'coordinator', platform: false, replied: false, readThrough: 0 })
  w.driver.slots.set(`${w.project.id}|coordinator`, { timer: null, running: true, again: false, wokenThrough: 0 })
  const machine = w.store.append(w.project.id, { type: 'thread.updated', threadId: 't_x', patch: { state: 'working' }, to: ['coordinator'] })
  w.driver.deliver(machine, 'message')
  assert.equal(w.got.length, 0, 'only the owner interrupts')
  w.store.append(w.project.id, { type: 'thread.runner', threadId: 't_x', key: 'coordinator', provider: 'codex', from: 'dsh' })
  w.store.append(w.project.id, { type: 'session.bound', key: 'coordinator', sessionId: 'session-c', generation: 2, runtime: 'codex' })
  w.driver.deliver(w.say('还在吗'), 'message')
  assert.equal(w.got.length, 0, 'Codex and Claude Code cannot be spoken to mid-round')
})

test('nothing is handed to one that is idle, or to a round the driver does not run', t => {
  const w = world(t, { status: 'idle' })
  w.driver.deliver(w.say('在吗'), 'message')
  assert.equal(w.got.length, 0, 'idle: the usual wake does it')
  w.agent.status = 'running'
  w.driver.deliver(w.say('还在吗'), 'message')
  assert.equal(w.got.length, 0, 'running on its own (a sub-agent, a continuation): not ours to interrupt')
})

/** A round that is really in the middle: it has something to do, and holds inside whenIdle until `go` lets it finish. */
function midRound(w, finish) {
  const first = w.say('先做这个')
  const slot = { timer: null, running: true, again: false, wokenThrough: 0 }
  w.driver.slots.set(`${w.project.id}|coordinator`, slot)
  w.driver.ensureAgent = async () => ({ agent: w.agent, continuity: false })
  w.driver.registerScoped = () => {}
  let go
  const held = new Promise(done => { go = done })
  w.agent.status = 'idle'
  w.agent.whenIdle = async () => { w.agent.status = 'running'; await held; w.agent.status = 'idle'; finish(w.driver.turns.get('session-c')) }
  return { first, slot, run: w.driver.run(w.project.id, 'coordinator', slot), go: () => go() }
}

test('a round that ends without answering gives the words back, so they wake it properly', async t => {
  const w = world(t)
  const { slot, run, go } = midRound(w, turn => { turn.platform = true; turn.readThrough = 0 })
  await new Promise(r => setTimeout(r, 5))
  const said = w.say('装 Elfy')
  w.driver.deliver(said, 'message')
  assert.equal(w.got.filter(x => /reason="steer"/.test(x)).length, 1)
  assert.equal(slot.wokenThrough, said.seq)
  go(); await run
  // It ended without answering, so those words are given back and a proper round takes them.
  assert.deepEqual(w.got.slice(0, 3).map(x => /reason="steer"/.test(x) ? '插话' : '唤醒'), ['唤醒', '插话', '唤醒'])
  assert.equal(w.got.filter(x => /reason="steer"/.test(x)).length, 1, 'handed in once, not again')
  assert.equal(w.project.cursors.get('coordinator') ?? 0, 0, 'and they stay unread until one reads them')
})

test('a round that does answer keeps them', async t => {
  const w = world(t)
  let said
  const { slot, run, go } = midRound(w, turn => { turn.platform = true; turn.replied = true; turn.readThrough = said.seq })
  await new Promise(r => setTimeout(r, 5))
  said = w.say('装 Elfy')
  w.driver.deliver(said, 'message')
  go(); await run
  assert.equal(slot.wokenThrough, said.seq); assert.equal(w.project.cursors.get('coordinator'), said.seq)
})

test('a round that hands over a file and says nothing is asked for the words', async t => {
  const w = world(t)
  const slot = { timer: null, running: true, again: false, wokenThrough: 0 }
  w.driver.slots.set(`${w.project.id}|coordinator`, slot)
  w.driver.ensureAgent = async () => ({ agent: w.agent, continuity: false })
  w.driver.registerScoped = () => {}
  w.agent.status = 'idle'
  // A machine event wakes it, so nothing is addressed to it: only the file it handed over owes words.
  w.store.append(w.project.id, { type: 'thread.updated', threadId: 't_a', patch: { state: 'working' }, to: ['coordinator'] })
  let round = 0
  w.agent.whenIdle = async () => { const turn = w.driver.turns.get('session-c'); turn.platform = true; if (++round === 1) turn.published = true; else turn.replied = true }
  await w.driver.run(w.project.id, 'coordinator', slot)
  assert.equal(w.got.length, 2)
  assert.match(w.got[1], /reason="file_without_words"/); assert.match(w.got[1], /只看到一个文件名[\s\S]*post_message/)
})

test('the task its executor runs is the one that hears it, not another task of the same project', t => {
  const w = world(t)
  const key = workerKey('t_a')
  w.store.append(w.project.id, { type: 'session.bound', key, sessionId: 'session-c', generation: 1 })
  w.driver.turns.set('session-c', { projectId: w.project.id, key, platform: false, replied: false, readThrough: 0 })
  w.driver.slots.set(`${w.project.id}|${key}`, { timer: null, running: true, again: false, wokenThrough: 0 })
  w.driver.deliver(w.store.append(w.project.id, { type: 'message.posted', messageId: 'm_other', threadId: null, author: { kind: 'human', id: 'owner' }, trust: 'principal', text: '群聊里说的', to: ['coordinator'] }), 'message')
  assert.equal(w.got.length, 0, 'said in the project chat: the task does not take it')
  w.driver.deliver(w.store.append(w.project.id, { type: 'message.posted', messageId: 'm_task', threadId: 't_a', author: { kind: 'human', id: 'owner' }, trust: 'principal', text: '这个先停下', to: [key] }), 'message')
  assert.equal(w.got.length, 1)
})
