// Owner 2026-12-01: every card in a batch said 「推荐」 on its first option although the executor gave no recommendation
// (it was told not to): the action defaulted to the first option. A card names a recommendation only when one was given.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectStore, workerKey } from '../lib/store.js'
import { Driver } from '../lib/driver.js'
import { Actions } from '../lib/actions.js'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'mira-decision-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new ProjectStore(join(root, 'data'), { warn() {} });store.load()
  const ctx = { logger: { warn() {} }, agents: { withoutInitiator: fn => fn(), get: () => undefined }, sessions: { flush: async () => {} }, get: () => undefined }
  const driver = new Driver(ctx, store, content => ({ content }));driver.schedule = () => {}
  const actions = new Actions(store, driver)
  const { projectId } = actions.createProject({ name: '拍板' })
  const project = store.get(projectId)
  const { threadId } = actions.openThread(project, { title: '定两件事', brief: '问一下' })
  return { root, store, actions, project, key: workerKey(threadId) }
}

test('a decision card names a recommendation only when the executor gave one, and keeps that across a reload', t => {
  const f = setup(t)
  const none = f.actions.requestDecision(f.project, f.key, { question: '10 秒还是 20 秒？', options: [{ label: '10 秒' }, { label: '20 秒' }] })
  const given = f.actions.requestDecision(f.project, f.key, { question: '开不开 PR？', options: [{ label: '开' }, { label: '不开' }], recommended: 1 })
  const outOfRange = f.actions.requestDecision(f.project, f.key, { question: '推不推？', options: [{ label: '推' }, { label: '不推' }], recommended: 5 })
  const read = store => id => store.get(f.project.id).decisions.get(id).recommended
  assert.equal(read(f.store)(none.decisionId), null, 'none given: none shown')
  assert.equal(read(f.store)(given.decisionId), 1)
  assert.equal(read(f.store)(outOfRange.decisionId), null, 'an index that names no option is no recommendation')
  const again = new ProjectStore(join(f.root, 'data'), { warn() {} });again.load()
  assert.equal(read(again)(none.decisionId), null)
  assert.equal(read(again)(given.decisionId), 1)
})
