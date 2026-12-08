/**
 * DSH-projects on this computer: lets tasks of DSH-projects run here. `install` pairs it and starts it at sign-in, `run` is
 * the program itself, the rest is for the person at this computer.
 */
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Link } from './link.mjs'
import { Net } from './net.mjs'
import { HOME, Settings } from './settings.mjs'
import { serveHands } from './hands.mjs'
import { serveLook } from './look.mjs'
import { isHome, tooWide } from './paths.mjs'
import { detect, findAgent, stopLeftovers } from './runners.mjs'
import { WINDOWS, computerName, describe, disable, enable, launch, output, renewProgram } from './system.mjs'

const APP = dirname(fileURLToPath(import.meta.url))
const LEVELS = { folder: '只在文件夹里改', full: '不限制' }
const sleep = ms => new Promise(done => setTimeout(done, ms))

/** What this program is, so the page can say when a newer one is there. The same sum as on the other side. */
export function version() {
  try {
    const names = ['main.mjs', 'link.mjs', 'net.mjs', 'settings.mjs', 'system.mjs', 'paths.mjs', 'limits.mjs', 'runners.mjs', 'tools.mjs', 'hands.mjs', 'look.mjs', 'chats.mjs']
    return createHash('sha256').update(Buffer.concat(names.map(n => readFileSync(join(APP, n))))).digest('hex').slice(0, 12)
  } catch { return '' }
}

// ---------------------------------------------------------------- one at a time, and how the other commands reach it

function controlPath() {
  const id = createHash('sha256').update(HOME).digest('hex').slice(0, 16)
  if (WINDOWS) return `\\\\.\\pipe\\dshc-control-${id}`
  const own = join(HOME, 'control.sock')
  return own.length < 100 ? own : `/tmp/dshc-${userInfo().uid}-${id}.sock`
}

function control(path, timeoutMs = 3000) {
  return new Promise((done, fail) => {
    const req = request({ socketPath: controlPath(), path, method: 'POST' }, res => {
      let data = ''
      res.setEncoding('utf8'); res.on('data', p => { data += p })
      res.on('end', () => { try { done(JSON.parse(data)) } catch (error) { fail(error) } })
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error('没有回应')))
    req.on('error', fail)
    req.end()
  })
}

async function claim(answer) {
  const server = createServer((req, res) => {
    const value = answer(req.url)
    res.writeHead(value ? 200 : 404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(value ?? {}))
  })
  for (let i = 0; i < 2; i++) {
    const error = await new Promise(done => { server.once('error', done); server.listen(controlPath(), () => { server.removeListener('error', done); done(null) }) })
    if (!error) { if (!WINDOWS) chmodSync(controlPath(), 0o600); return server }
    if (error.code !== 'EADDRINUSE') throw error
    try { await control('/status'); return null } catch { if (WINDOWS) return null; rmSync(controlPath(), { force: true }) }
  }
  return null
}

async function run() {
  const settings = new Settings()
  if (!settings.paired && !settings.joining) { console.error('这台电脑还没有接上 DSH-projects。在页面「助理设置 → 电脑」里点「添加电脑」，复制那条命令来跑。'); process.exit(2) }
  let link = null
  const server = await claim(url => {
    if (url === '/status') return { pid: process.pid, online: link?.online ?? false, runs: link?.runs.size ?? 0 }
    if (url === '/changed') { link?.changed(); return { ok: true } }
    if (url === '/quit') { setTimeout(() => quit(), 50); return { ok: true } }
    return null
  })
  if (!server) { console.log('已经在运行了。'); process.exit(3) }
  const quit = () => { link?.stop(); server.close(); setTimeout(() => process.exit(0), 300) }
  process.on('SIGTERM', quit); process.on('SIGINT', quit)
  if (!settings.paired && !await letIn(settings)) { await disable(settings.home); process.exit(0) }
  link = new Link(settings, {
    version: version(), update: () => renew(settings),
    // Ended so that what watches over it (launchd, systemd, the watching process on Windows) starts the new one.
    restart: () => { link?.stop(); server.close(); setTimeout(() => process.exit(4), 300) },
  })
  const left = await stopLeftovers(join(settings.home, 'run'))
  settings.log(`启动，版本 ${version()}${left ? `，停掉了上次留下的 ${left} 个` : ''}`)
  await link.start()
}

/** The newest program, fetched from where this one came from. */
async function renew(settings) {
  const net = new Net({ base: settings.value.base })
  await renewProgram({ app: APP, home: settings.home, get: async path => { for (let i = 0; ; i++) { try { return await net.get(path, { timeoutMs: 60_000 }) } catch (error) { if (i >= 2) throw error; await sleep(2000) } } } })
  settings.log('换成了新版')
}

/** Waits for the owner's yes on the page. True once this computer has its key. */
async function letIn(settings) {
  const { base, joinId, secret } = settings.joining, net = new Net({ base })
  settings.log('等网页上点同意')
  for (;;) {
    let r = null
    try { r = await net.post('/api/desktop/computer/joined', { joinId, secret }, { auth: false, timeoutMs: 20_000 }) } catch (error) { if (error?.status === 404) r = { state: 'gone' } }
    if (r?.state === 'in') {
      settings.setKey(r.key)
      settings.save({ base, computerId: r.computerId, name: r.name })
      settings.setJoining(null)
      settings.log(`已同意，名字是「${r.name}」`)
      return true
    }
    if (r?.state === 'refused' || r?.state === 'gone') { settings.setJoining(null); settings.log(r.state === 'refused' ? '网页上点了不同意' : '等太久了，要再跑一次安装命令'); return false }
    await sleep(3000)
  }
}

/** Windows has nothing that brings a sign-in program back when it stops: this does. */
async function watch() {
  for (;;) {
    const code = await new Promise(done => {
      const child = spawn(process.execPath, [join(APP, 'main.mjs'), 'run'], { stdio: 'ignore', windowsHide: true })
      child.once('error', () => done(1)); child.once('exit', c => done(c ?? 1))
    })
    if (code === 0 || code === 2 || code === 3) return
    await sleep(15_000)
  }
}

// ---------------------------------------------------------------- pairing

async function install(args) {
  const base = args[args.indexOf('--base') + 1], code = process.env.DSH_CODE || ''
  if (!args.includes('--base') || !/^https?:\/\//.test(base ?? '')) throw new Error('缺少 --base')
  const settings = new Settings(), net = new Net({ base, key: () => settings.key })
  // Installed again on a computer that is already in: it stays the same computer, with its tasks and folders.
  let known = false
  if (settings.paired && settings.value.base === base) {
    try { await net.post('/api/desktop/computer/poll', { hello: true }, { timeoutMs: 20_000 }); known = true } catch (error) { if (error?.status !== 401) throw error }
  }
  if (known) { settings.save({ path: process.env.PATH ?? process.env.Path ?? '' }); console.log(`这台电脑已经接上（「${settings.value.name}」），程序换成最新的了。`) }
  else if (!code) {
    // No code to pass on: the owner says yes on the page. The program itself waits for that, so this ends at once.
    try { await control('/quit'); await sleep(1500) } catch { /* not running */ }
    const name = process.env.DSH_NAME || await computerName()
    const asked = await net.post('/api/desktop/computer/join', { name, platform: process.platform, system: await describe() }, { auth: false, timeoutMs: 30_000 })
    settings.save({ base, computerId: '', name, path: process.env.PATH ?? process.env.Path ?? '' })
    settings.setJoining({ base, joinId: asked.joinId, secret: asked.secret, digits: asked.digits, expiresAt: asked.expiresAt })
    console.log(`\n还差一步，要主人点一下同意：\n  在手机或任何电脑上打开 DSH-projects → 个人助理 → 助理设置 → 电脑\n  找到「${name}」，核对四个数字  ${asked.digits}  ，点「同意」。\n点完它会自己连上，15 分钟内有效。这个窗口可以关掉。\n`)
  }
  else {
    const paired = await net.post('/api/desktop/computer/pair', { code, name: process.env.DSH_NAME || await computerName(), platform: process.platform, system: await describe() }, { auth: false, timeoutMs: 30_000 })
    settings.save({ base, computerId: paired.computerId, name: paired.name, path: process.env.PATH ?? process.env.Path ?? '' })
    settings.setKey(paired.key)
    console.log(`已接上，名字是「${paired.name}」。`)
  }
  const agents = await detect(settings), found = { codex: 'Codex', claude: 'Claude Code' }
  console.log(Object.keys(agents).length ? `这台电脑上有：${Object.entries(agents).map(([id, a]) => `${found[id]} ${a.version}`).join('、')}` : '这台电脑上没有 Codex 或 Claude Code。没关系，任务可以用 DSH 来做；以后装好了会自动认出来。')
  try { await control('/quit'); await sleep(1500) } catch { /* not running */ }
  if (args.includes('--no-start')) return
  if (!await enable(settings.home)) throw new Error('没能设成登录后自动启动')
  if (!settings.paired) return
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    try { if ((await control('/status')).online) { console.log(`已经在线，以后登录这台电脑会自动启动。\n任务默认在 ${settings.value.workspace} 里做，只能改这里面的东西。\n要放行别的文件夹，或者要它不受限制，在页面「助理设置 → 电脑」里点，这台电脑上会弹窗让你确认。`); return } } catch { /* not up yet */ }
  }
  console.log(`装好了，但还没连上。日志在 ${join(settings.home, 'log.txt')}`)
}

async function uninstall() {
  const settings = new Settings()
  await disable(settings.home)
  try { await control('/quit') } catch { /* not running */ }
  await sleep(800)
  for (const name of ['settings.json', 'key', 'join.json', 'start.ps1', 'run', 'error.txt']) rmSync(join(settings.home, name), { recursive: true, force: true })
  console.log('已卸下：不再自动启动，钥匙也删了。在页面「助理设置 → 电脑」里把它移除就彻底断开。任务做的文件没有动。')
}

async function status() {
  const settings = new Settings(), v = settings.value
  if (!settings.paired && settings.joining) return console.log(`还差一步：在网页「助理设置 → 电脑」里找到「${v.name}」，核对四个数字 ${settings.joining.digits}，点「同意」。`)
  if (!settings.paired) return console.log('这台电脑还没有接上 DSH-projects。')
  let state = '没在运行'
  try { const s = await control('/status'); state = s.online ? `在线${s.runs ? `，正在做 ${s.runs} 件事` : ''}` : '在运行，还没连上' } catch { /* not running */ }
  console.log(`名字：${v.name}\n状态：${state}${v.paused ? '（已暂停）' : ''}\n权限：${LEVELS[v.level]}${v.screen ? '，可以看屏幕和操作' : ''}\nAI 对话记录：${v.chats ? '给看（只能看）' : '不给看'}\n默认文件夹：${v.workspace}`)
  for (const f of v.folders) console.log(`放行的文件夹：${f.path}（${f.write ? '可以改' : '只能看'}，${f.id}）`)
  console.log(`日志：${join(settings.home, 'log.txt')}，做过什么：${join(settings.home, 'audit.log')}`)
}

/** The agents the person uses on this computer get the looking tools (look.mjs). */
async function connectAgents() {
  const settings = new Settings(), main = join(APP, 'main.mjs'), own = [process.execPath, main, 'mcp']
  const how = { claude: { name: 'Claude Code', off: ['mcp', 'remove', '--scope', 'user', 'dsh'], on: ['mcp', 'add', '--scope', 'user', 'dsh', '--', ...own] }, codex: { name: 'Codex', off: ['mcp', 'remove', 'dsh'], on: ['mcp', 'add', 'dsh', '--', ...own] } }
  let any = false
  for (const [id, { name, off, on }] of Object.entries(how)) {
    const file = findAgent(settings, id)
    if (!file) continue
    const run = args => { const at = launch(file, args); return output(at.file, at.args, { timeoutMs: 30_000 }) }
    await run(off)
    const r = await run(on)
    console.log(r.ok ? `${name}：已接上。重新打开 ${name} 就能用。` : `${name}：没接上（${(r.err || r.out).trim().split('\n').at(-1)?.slice(0, 160) ?? ''}）`)
    any = any || r.ok
  }
  console.log(any ? '工具的名字都以 dsh_ 开头，先用 dsh_places。' : `这台电脑上没有找到 Claude Code 或 Codex。别的 AI 用这个工具服务：${own.map(a => JSON.stringify(a)).join(' ')}`)
}

/** A change made here, at the computer; the running program takes it up at once. */
async function change(apply) {
  const settings = new Settings()
  const said = apply(settings)
  try { await control('/changed') } catch { /* it reads them when it starts */ }
  console.log(said)
}

async function main([name, ...args]) {
  switch (name) {
    case 'install': return install(args)
    case 'run': return run()
    case 'watch': return watch()
    case 'hands': return serveHands()
    case 'mcp': return serveLook()
    case 'ai': return connectAgents()
    case 'status': return status()
    case 'uninstall': return uninstall()
    case 'stop': try { await control('/quit'); console.log('已停下。') } catch { console.log('没在运行。') } return
    case 'start': console.log(await enable(new Settings().home) ? '已启动。' : '没能启动。'); return
    case 'pause': return change(s => { s.save({ paused: true }); return '已暂停：正在做的会停下，不再接新的。' })
    case 'resume': return change(s => { s.save({ paused: false }); return '已恢复。' })
    case 'level': if (!Object.hasOwn(LEVELS, args[0])) throw new Error('权限只有 folder（只在文件夹里改）和 full（不限制）')
      return change(s => { s.save({ level: args[0] }); return `权限：${LEVELS[args[0]]}` })
    case 'chats': return change(s => { s.save({ chats: args[0] === 'on' }); return args[0] === 'on' ? '已允许你其他电脑上的 AI 看这台电脑上的 AI 对话记录（只能看，像密钥的字打码）。' : '已不再给看 AI 对话记录。' })
    case 'screen': return change(s => { s.save({ screen: args[0] === 'on' }); return args[0] === 'on' ? '已允许看屏幕和操作。' : '已关掉看屏幕和操作。' })
    case 'folder': {
      if (args[0] === 'remove') return change(s => { s.removeFolder(args[1]); return '已不再放行。' })
      const path = resolve(args[1] ?? '')
      if (args[0] !== 'add' || !args[1] || !existsSync(path) || !statSync(path).isDirectory()) throw new Error('用法：folder add <文件夹> [--read]，或者 folder remove <编号>')
      if (tooWide(path, homedir())) throw new Error('这个文件夹太大了（整个磁盘），选里面的一个')
      const whole = isHome(path, homedir())
      return change(s => { const f = s.addFolder(path, { label: whole ? '个人目录' : basename(path), write: !args.includes('--read'), whole }); return `已放行 ${path}（${f.write ? '可以改' : '只能看'}，编号 ${f.id}）` })
    }
    default: console.log('用法：status、pause、resume、folder add/remove、level folder/full、screen on/off、chats on/off、stop、start、uninstall')
  }
}

// Whoever was reading the output may be gone; that is no reason to stop half-way.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {})
// Started as a program, not read by a test.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch(error => { console.error(String(error?.message ?? error)); process.exit(1) })
