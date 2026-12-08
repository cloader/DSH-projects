/**
 * The link to DSH-projects: waits for work, starts it, and reports what happens. Everything goes outwards; when the
 * connection drops, the work goes on and its reports are kept until they get through.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { chmodSync, closeSync, fstatSync, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { HttpError, Net } from './net.mjs'
import { Refused, baseFor, isHome, plainError, realOf, tooWide, within } from './paths.mjs'
import { HandsProcess, commandsAllowed } from './hands.mjs'
import { detect, runTurn } from './runners.mjs'
import { WINDOWS, choose, describe, pickFolder } from './system.mjs'

const PIECE = 512 * 1024, FILE_MAX = 64 * 1024 * 1024, DETECT_MS = 10 * 60_000, RUNS_MAX = 4
const sleep = ms => new Promise(done => setTimeout(done, ms))

export class Link {
  constructor(settings, { version = '', net, dialogs = { choose, pickFolder }, detectAgents = detect, turn = runTurn, hands, update = null, restart = null } = {}) {
    this.settings = settings
    this.version = version
    this.net = net ?? new Net({ base: settings.value.base, key: () => settings.key })
    this.dialogs = dialogs
    this.detectAgents = detectAgents
    this.turn = turn
    this.hands = hands ?? new HandsProcess(settings)
    /** Puts the newest program in place of this one, and starts it (main.mjs). */
    this.update = update
    this.restart = restart
    /** Run id → { events, next, stop, over, pipe, … }. */
    this.runs = new Map()
    this.queue = []
    /** Rounds told to stop whose agent is still on its way out. */
    this.stopping = new Set()
    this.seen = []
    this.acks = []
    this.sent = ''
    this.stopped = false
    this.online = false
    this.info = null
    this.detectedAt = 0
    this.poke = null
  }

  async describe(force = false) {
    if (force || !this.info || Date.now() - this.detectedAt > DETECT_MS) {
      this.agents = await this.detectAgents(this.settings)
      this.system ??= await describe()
      this.detectedAt = Date.now()
    }
    const v = this.settings.value
    this.info = { version: this.version, platform: process.platform, system: this.system, level: v.level, commands: commandsAllowed(this.settings), screen: v.screen, chats: v.chats, update: Boolean(this.update), paused: v.paused, executors: this.agents,
      folders: v.folders.map(f => ({ id: f.id, label: f.label, path: f.path, write: f.write, ...(f.whole ? { whole: true } : {}) })) }
    return this.info
  }

  // ------------------------------------------------------------ waiting for work

  async start() {
    let wait = 1000
    while (!this.stopped) {
      try {
        await this.poll()
        if (!this.online) { this.online = true; this.settings.log('已连上总台') }
        wait = 1000
      } catch (error) {
        if (this.stopped) break
        if (error instanceof HttpError && error.status === 401) {
          this.settings.log('总台不认这台电脑的钥匙了（可能在页面上被移除）。要再接上，重新添加一次')
          this.stopRuns('这台电脑已被移除')
          await sleep(60_000)
          continue
        }
        if (this.online) { this.online = false; this.settings.log(`和总台断开：${error?.message ?? error}`) }
        this.sent = ''
        await sleep(wait + Math.random() * 500)
        wait = Math.min(wait * 2, 30_000)
      }
    }
  }

  async poll() {
    const info = JSON.stringify(await this.describe())
    const acks = this.acks.slice(0, 200), changed = info !== this.sent, gone = new AbortController()
    this.poke = () => gone.abort()
    let reply
    try {
      reply = await this.net.post('/api/desktop/computer/poll', { ack: acks, runs: [...this.runs.keys()].filter(id => !this.runs.get(id).over), ...(changed ? { info: this.info } : {}), ...(this.online ? {} : { hello: true }) }, { timeoutMs: 45_000, signal: gone.signal })
    } catch (error) { if (gone.signal.aborted && !this.stopped) return; throw error } finally { this.poke = null }
    if (changed) this.sent = info
    this.acks = this.acks.slice(acks.length)
    if (typeof reply.name === 'string' && reply.name && reply.name !== this.settings.value.name) this.settings.save({ name: reply.name.slice(0, 40) })
    for (const item of Array.isArray(reply.items) ? reply.items : []) this.take(item)
    // Paused on the page: agents and single commands alike.
    if (reply.paused === true) this.stopRuns('这台电脑已暂停')
  }

  /** Each item once, even when it is handed over again. */
  take(item) {
    if (!item || typeof item.id !== 'string') return
    if (!this.acks.includes(item.id)) this.acks.push(item.id)
    if (this.seen.includes(item.id)) return
    this.seen.push(item.id)
    if (this.seen.length > 500) this.seen.splice(0, 250)
    if (item.kind === 'run') this.begin(item.run, item.job ?? {})
    else if (item.kind === 'cancel') this.cancel(item.run)
    else if (item.kind === 'request') void this.answer(item)
  }

  async answer(item) {
    let reply
    try {
      if (this.settings.value.paused && item.op !== 'ask') throw new Refused('这台电脑已暂停')
      const data = item.op === 'ask' ? await this.asked(item.args ?? {}) : await this.hands.do(item.op, item.args ?? {})
      reply = { ok: true, data }
      this.settings.audit({ op: item.op, path: item.args?.path, command: item.args?.command?.slice?.(0, 300), ok: true })
    } catch (error) {
      reply = { ok: false, error: plainError(error, item.args?.path) }
      this.settings.audit({ op: item.op, path: item.args?.path, command: item.args?.command?.slice?.(0, 300), ok: false, error: reply.error.slice(0, 200) })
    }
    for (let i = 0; i < 5; i++) { try { await this.net.post('/api/desktop/computer/result', { id: item.id, ...reply }); return } catch { await sleep(1000 * (i + 1)) } }
  }

  // ------------------------------------------------------------ what only the person here decides

  /** A change asked for on the page. Anything that gives more is put to the person at this computer first. */
  async asked({ op, folderId, task, why, path: wanted }) {
    const v = this.settings.value, line = (value, most) => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim().slice(0, most)
    // Who asks: the page, or a task (its title and what it says it is about to do).
    const asks = what => line(task, 40) ? `任务「${line(task, 40)}」要${what}。允许吗？` : `让派到这台电脑的任务${what}？`, said = line(why, 60) ? `\n它说：${line(why, 60)}\n` : ''
    let done = false
    if (op === 'add_folder') {
      // Named by the assistant: the person here only says yes or no, instead of finding it in a file window.
      const named = typeof wanted === 'string' && wanted.trim() !== ''
      let path = null
      if (named) {
        path = realOf(wanted.trim())
        if (!path) throw new Refused('这台电脑上没有这个文件夹')
        if (tooWide(path, homedir())) throw new Refused('这个文件夹太大了（整个磁盘）。说一个里面的文件夹')
        if (!isHome(path, homedir())) {
          const pressed = await this.dialogs.choose(`${asks(`读这台电脑上的 ${path}`)}\n${said}\n${path}\n\n允许以后，派到这台电脑的任务能用这个文件夹。随时可以在页面「助理设置 → 电脑」里移除。`, ['只能看', '可以改里面的文件', '不允许'])
          if (pressed === 0 || pressed === 1) { this.settings.addFolder(path, { label: basename(path) || path, write: pressed === 1 }); done = true }
          return { done, info: await this.describe() }
        }
      } else path = await this.dialogs.pickFolder('让 DSH-projects 可以用哪个文件夹？')
      if (path) {
        if (tooWide(path, homedir())) throw new Refused('这个文件夹太大了（整个磁盘）。选里面的一个文件夹')
        if (isHome(path, homedir())) {
          const yes = await this.dialogs.choose('放行整个个人目录？\n\n只能看，不能改。隐藏文件夹、资源库，还有看起来像密钥的文件不给看。', ['放行', '不放行'])
          if (yes === 0) { this.settings.addFolder(path, { label: '个人目录', write: false, whole: true }); done = true }
          return { done, info: await this.describe() }
        }
        const pressed = await this.dialogs.choose(`放行这个文件夹？\n\n${path}\n\n放行后，你派到这台电脑的任务可以用它。`, ['可以改里面的文件', '只能看', '不放行'])
        if (pressed === 0 || pressed === 1) { this.settings.addFolder(path, { label: basename(path) || path, write: pressed === 0 }); done = true }
      }
    } else if (op === 'remove_folder') { this.settings.removeFolder(String(folderId ?? '')); done = true }
    else if (op === 'level_folder') { this.settings.save({ level: 'folder' }); done = true }
    else if (op === 'level_full') {
      const pressed = v.level === 'full' ? 0 : await this.dialogs.choose(`${asks('在这台电脑上装软件、跑命令')}\n${said}\n允许以后，派到这台电脑的任务都能用你的账号跑任何命令、读写任何文件，包括登录信息。随时可以在页面「助理设置 → 电脑」里关掉。`, ['允许', '不允许'])
      if (pressed === 0) { this.settings.save({ level: 'full' }); done = true }
    } else if (op === 'screen_on') {
      const pressed = v.screen ? 0 : await this.dialogs.choose(`${asks('看这台电脑的屏幕、操作鼠标键盘')}\n${said}\n允许以后，派到这台电脑的任务都能看到屏幕上的一切，也能替你点和输入。随时可以在页面「助理设置 → 电脑」里关掉。`, ['允许', '不允许'])
      if (pressed === 0) { this.settings.save({ screen: true }); done = true }
    } else if (op === 'screen_off') { this.settings.save({ screen: false }); done = true }
    else if (op === 'chats_on') {
      const pressed = v.chats ? 0 : await this.dialogs.choose('让你的其他电脑上的 AI 看这台电脑上的 AI 对话记录？\n\n包括你和 Claude Code、Codex 说过的话，还有它们记的笔记。看起来像密钥的字会打码。', ['允许', '取消'])
      if (pressed === 0) { this.settings.save({ chats: true }); done = true }
    } else if (op === 'chats_off') { this.settings.save({ chats: false }); done = true }
    else if (op === 'look_on') {
      // The hub keeps this one, but it is about this computer, so the person here says yes to it.
      const pressed = await this.dialogs.choose(`${asks('让这台电脑上的 AI 看你其他电脑上的文件和你的项目')}\n${said}\n允许以后，你在这台电脑上用的 Claude Code、Codex 能看到那些（只能看，密钥不给）。随时可以在页面「助理设置 → 电脑」里关掉。`, ['允许', '不允许'])
      if (pressed === 0) done = true
    }
    else if (op === 'update' && this.update) {
      const pressed = await this.dialogs.choose('DSH-projects 的小程序有新版，现在更新？\n\n只换程序文件，旧的另存一份。正在这台电脑上做的任务会断一下，再自动接着做。', ['更新', '先不用'])
      if (pressed === 0) { await this.update(); done = true; setTimeout(() => this.restart?.(), 1500) }
    }
    else throw new Refused('不支持这个操作')
    return { done, info: await this.describe() }
  }

  // ------------------------------------------------------------ rounds of tasks

  begin(id, job) {
    if (typeof id !== 'string' || this.runs.has(id)) return
    const run = { id, job, events: [], next: 0, sending: false, over: false, turn: null, server: null, stopWhy: null }
    this.runs.set(id, run)
    if ([...this.runs.values()].filter(r => r.turn && !r.over).length >= RUNS_MAX) this.queue.push(run)
    else void this.carry(run)
  }

  async carry(run) {
    const { job } = run, name = { codex: 'Codex', claude: 'Claude Code' }[job.runtime] ?? job.runtime
    let outcome
    run.turn = { stop: why => { run.stopWhy = why } }
    try {
      if (this.settings.value.paused) { run.lost = true; throw new Refused('这台电脑已暂停，恢复后会接着做') }
      const base = baseFor(this.settings, { folder: job.folder, project: job.project })
      if (!base.write) throw new Refused(`「${base.label}」在这台电脑上是只读的，不能在里面跑 ${name}`)
      run.cwd = base.path
      this.report(run, { t: 'folder', path: base.path })
      await this.serve(run)
      // One that was just told to stop must be gone first: two must not work on the same files.
      while (this.stopping.size) await Promise.allSettled([...this.stopping])
      if (run.stopWhy) throw new Refused(run.stopWhy)
      this.settings.audit({ run: run.id, runtime: job.runtime, folder: base.path, project: job.project?.name, what: 'start' })
      run.turn = this.turn({
        runtime: job.runtime, settings: this.settings, prompt: String(job.prompt ?? ''), model: typeof job.model === 'string' ? job.model : null, resume: typeof job.resume === 'string' ? job.resume : null,
        cwd: base.path, pipe: run.pipe, token: run.token, runDir: join(this.settings.home, 'run', run.id.replace(/[^A-Za-z0-9-]/g, '')),
        timeoutMs: Math.min(Number(job.timeoutMs) || 20 * 60_000, 6 * 3600_000), inactivityMs: Math.min(Number(job.inactivityMs) || 10 * 60_000, 3600_000), report: event => this.report(run, event),
      })
      outcome = await run.turn.done
    } catch (error) { outcome = { ok: false, error: String(error?.message ?? error).slice(0, 4000) } }
    // Stopped from here (paused, the program going down), not by the agent: it is taken up again later.
    if (run.lost && !outcome.ok) outcome = { ...outcome, lost: true }
    this.settings.audit({ run: run.id, what: 'end', ok: outcome.ok === true, ...(outcome.ok ? {} : { error: String(outcome.error ?? '').slice(0, 200) }) })
    run.server?.close()
    if (run.socketDir) rmSync(run.socketDir, { recursive: true, force: true })
    run.finished = true
    this.report(run, { t: 'done', ...outcome })
    if (run.over) this.runs.delete(run.id)
    const next = this.queue.shift()
    if (next && !next.over) void this.carry(next)
  }

  /** The agent of this round gets the project tools from here, over a private pipe with a word only it was given. */
  async serve(run) {
    run.token = randomBytes(24).toString('base64url')
    if (WINDOWS) run.pipe = `\\\\.\\pipe\\dshc-${randomBytes(16).toString('hex')}`
    else {
      run.socketDir = join(tmpdir(), `dshc-${randomBytes(5).toString('hex')}`)
      mkdirSync(run.socketDir, { mode: 0o700 })
      run.pipe = join(run.socketDir, 's')
    }
    run.server = createServer(async (request, response) => {
      const reply = (status, value) => { response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); response.end(JSON.stringify(value)) }
      try {
        if (request.method !== 'POST' || request.headers['x-run'] !== run.token) return reply(403, { error: '没有权限' })
        const parts = []; let size = 0
        for await (const part of request) { size += part.length; if (size > 2 * 1024 * 1024) return reply(413, { error: '请求太大' }); parts.push(part) }
        const body = parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}
        if (request.url === '/tools') { const r = await this.hub('tool', { run: run.id }); return reply(200, { tools: r.tools ?? [] }) }
        if (request.url !== '/call') return reply(404, { error: '没有这个' })
        reply(200, { text: await this.call(run, body) })
      } catch (error) { reply(400, { error: String(error?.message ?? error).slice(0, 4000) }) }
    })
    await new Promise((done, fail) => { run.server.once('error', fail); run.server.listen(run.pipe, done) })
    if (!WINDOWS) chmodSync(run.pipe, 0o600)
  }

  async hub(op, body, options) {
    const reply = await this.net.post(`/api/desktop/computer/${op}`, body, { timeoutMs: 170_000, ...options })
    if (reply.known === false) throw new Error('这一轮已经结束')
    if (reply.error) throw new Error(reply.error)
    return reply
  }

  async call(run, { name, args = {}, callId }) {
    if (name === 'artifact_publish') {
      const upload = await this.upload(run, args.source_path || args.path)
      return (await this.hub('tool', { run: run.id, name, args, callId, upload })).text
    }
    if (name === 'project_files_fetch') return this.fetch(run, args)
    return (await this.hub('tool', { run: run.id, name, args, callId })).text
  }

  /** A file of the folder goes up in pieces. Nothing outside the folder can be sent this way. */
  async upload(run, path) {
    const { full } = within(run.cwd, path)
    if (!statSync(full).isFile()) throw new Refused('只能发布普通文件')
    const handle = openSync(full, 'r')
    try {
      const info = fstatSync(handle)
      if (info.size > FILE_MAX) throw new Refused('文件超过 64 MB')
      const chunks = [], sum = createHash('sha256')
      let offset = 0
      do {
        const buffer = Buffer.alloc(Math.min(PIECE, info.size - offset)), read = readSync(handle, buffer, 0, buffer.length, offset)
        if (read < buffer.length) throw new Refused('文件在读取时变了，再试一次')
        sum.update(buffer)
        chunks.push((await this.hub('chunk', { run: run.id, data: buffer.toString('base64') })).sha256)
        offset += read
      } while (offset < info.size)
      return { chunks, size: info.size, sha256: sum.digest('hex') }
    } finally { closeSync(handle) }
  }

  async fetch(run, { path, to, revision }) {
    const { full, rel } = within(run.cwd, to || path), parts = []
    let offset = 0, last
    do { last = await this.hub('file', { run: run.id, path, revision, offset }); parts.push(Buffer.from(last.data, 'base64')); offset = last.nextOffset } while (offset !== null && offset !== undefined)
    const bytes = Buffer.concat(parts)
    if (createHash('sha256').update(bytes).digest('hex') !== last.sha256) throw new Error('文件在路上变了，再试一次')
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, bytes)
    return `已取到 ${rel}（${bytes.length} 字节）。`
  }

  // ------------------------------------------------------------ reports

  report(run, event) {
    if (run.over) return
    run.events.push(event)
    void this.flush(run)
  }

  async flush(run) {
    if (run.sending) return
    run.sending = true
    let wait = 500
    while (run.events.length && !run.over && !this.stopped) {
      const batch = run.events.slice(0, 100)
      try {
        const reply = await this.net.post('/api/desktop/computer/events', { run: run.id, from: run.next, events: batch }, { timeoutMs: 30_000 })
        run.events.splice(0, batch.length); run.next += batch.length
        wait = 500
        if (reply.known === false) { if (!run.finished) this.halt(run, '总台已经结束了这一轮'); run.over = true }
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) { this.halt(run, '这台电脑已被移除'); run.over = true; break }
        await sleep(wait); wait = Math.min(wait * 2, 15_000)
      }
    }
    run.sending = false
    if (run.over || (run.finished && !run.events.length)) { run.over = true; this.runs.delete(run.id) }
    else if (run.events.length && !this.stopped) void this.flush(run)
  }

  halt(run, why) {
    run.turn?.stop(why)
    const ended = run.turn?.done
    if (!ended || this.stopping.has(ended)) return
    this.stopping.add(ended)
    void Promise.resolve(ended).catch(() => {}).finally(() => this.stopping.delete(ended))
  }

  cancel(id) {
    const run = this.runs.get(id)
    if (!run) return
    this.queue = this.queue.filter(r => r !== run)
    this.halt(run, '已经叫停')
    run.over = true
    if (!run.turn) this.runs.delete(id)
  }

  stopRuns(why) { for (const run of this.runs.values()) { run.lost = true; this.halt(run, why) } this.hands.stop() }

  /** Something here changed (a folder, paused): tell the other side now instead of at the next wait. */
  changed() { this.settings.load(); if (this.settings.value.paused) this.stopRuns('这台电脑已暂停，恢复后会接着做'); this.poke?.() }

  stop() { this.stopped = true; this.stopRuns('这台电脑上的程序正在停下'); this.hands.close?.(); this.poke?.() }
}


