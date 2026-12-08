/** The project tools, as a tool server the agent on this computer starts. It only talks to the program that started the agent. */
import { request } from 'node:http'
import { createInterface } from 'node:readline'

const [pipe, token] = process.argv.slice(2)
if (!pipe || !token) process.exit(2)
const send = message => process.stdout.write(JSON.stringify(message) + '\n')

function ask(path, body) {
  return new Promise((done, fail) => {
    const req = request({ socketPath: pipe, path, method: 'POST', headers: { 'content-type': 'application/json', 'x-run': token } }, res => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', part => { data += part })
      res.on('end', () => { try { const value = JSON.parse(data); res.statusCode === 200 ? done(value) : fail(new Error(value.error || '没有做成')) } catch (error) { fail(error) } })
    })
    req.on('error', fail)
    req.setTimeout(180_000, () => req.destroy(new Error('工具没有在限定时间内回应')))
    req.end(JSON.stringify(body ?? {}))
  })
}

async function handle({ id, method, params }) {
  if (id === undefined) return
  try {
    if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mira-project', version: '1.0.0' },
      instructions: '这些工具只操作当前项目任务。被唤醒后先 inbox_read；对用户说话用 post_message；交付用 update_card。' } })
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} })
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: (await ask('/tools')).tools } })
    if (method === 'tools/call') {
      try { return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: (await ask('/call', { name: params?.name, args: params?.arguments ?? {}, callId: `${id}` })).text }] } }) }
      catch (error) { return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true } }) }
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
  } catch (error) { send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(error?.message ?? error) } }) }
}

let open = 0, over = false
createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  let message
  try { message = JSON.parse(line) } catch { return }
  open++
  handle(message).finally(() => { open--; if (over && open === 0) process.exit(0) })
}).on('close', () => { over = true; if (open === 0) process.exit(0) })
