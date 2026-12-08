import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

let client
runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(definition) { client = definition.factory(() => ({})) } } },
})

// DSH's turn location: steps, each with its assistant-step blocks.
const step = (...blocks) => ({ data: new Map([['assistant-step', { blocks }]]) })
const tool = (callId, name, args) => ({ kind: 'tool-call', callId, name, argsRaw: typeof args === 'string' ? args : JSON.stringify(args) })

test('a finished turn gives back what it said through post_message, in order, and nothing else', () => {
  const turn = { turn: 7, status: 'closed', steps: [
    step(tool('a', 'bash', { command: 'ls' })),
    step({ kind: 'text', text: '内心独白' }, tool('b', 'post_message', { text: '  第一条\n换行  ', file_paths: ['x.md'] })),
    step(tool('c', 'post_message', { text: '' }), tool('d', 'post_message', '{"text":')),
    step(tool('e', 'post_message', { text: '第二条' }), tool('f', 'no_reply', { reason: '已回复' })),
    {},
  ] }
  assert.deepEqual(JSON.parse(JSON.stringify(client.turnPosts(turn))), [{ id: 'b', text: '第一条\n换行' }, { id: 'e', text: '第二条' }])
})

test('a turn with no steps, or no words for the owner, gives back nothing', () => {
  assert.equal(client.turnPosts(undefined).length, 0)
  assert.equal(client.turnPosts({ steps: [step(tool('a', 'no_reply', { reason: 'x' }))] }).length, 0)
})
