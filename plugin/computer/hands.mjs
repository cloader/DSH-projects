/** Reading, writing and running on this computer, inside one folder, for the assistant that runs elsewhere. */
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chats } from './chats.mjs'
import { sandboxProfile } from './limits.mjs'
import { Refused, baseFor, holdsKeys, homeOff, masked, within } from './paths.mjs'
import { MAC, WINDOWS, act, childEnv, killTree, look, searchPath, start } from './system.mjs'

const TEXT_MAX = 4 * 1024 * 1024, OUT_MAX = 60_000, PIECE = 1024 * 1024, FILE_MAX = 2 * 1024 * 1024 * 1024
const SKIP = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.next', 'dist', 'build', 'target'])
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function textOf(file) {
  const info = statSync(file)
  if (!info.isFile()) throw new Refused('这不是一个普通文件')
  if (info.size > TEXT_MAX) throw new Refused('文件太大，没法当文本读')
  const bytes = readFileSync(file)
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new Refused('这不是 UTF-8 文本') }
  return { text, sha256: sha(bytes), size: bytes.length }
}

/** A big file is summed piece by piece. */
function fileSum(file) {
  const sum = createHash('sha256'), buffer = Buffer.allocUnsafe(4 * 1024 * 1024), handle = openSync(file, 'r')
  try { for (let n; (n = readSync(handle, buffer, 0, buffer.length, null)) > 0;) sum.update(buffer.subarray(0, n)) } finally { closeSync(handle) }
  return sum.digest('hex')
}
function save(file, bytes) { saveFrom(file, null, bytes) }
/** In one step, so that nobody sees half a file. */
function saveFrom(file, from, bytes) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = join(dirname(file), `.dshc-${process.pid}-${Date.now().toString(36)}.tmp`)
  try {
    if (from === null) writeFileSync(temp, bytes); else copyFileSync(from, temp)
    // What was there keeps its permissions (a script stays runnable).
    if (!WINDOWS && existsSync(file)) chmodSync(temp, statSync(file).mode & 0o777)
    renameSync(temp, file)
  } finally { rmSync(temp, { force: true }) }
}

/** May commands run here for an assistant that is not on this computer, and are they held to the folder? */
export function commandsAllowed(settings) { return settings.value.level === 'full' || MAC }

/** On a Mac the system itself holds a command to the folder (limits.mjs). */
export function sandboxed(settings, base, shell, home = homedir()) {
  return { file: '/usr/bin/sandbox-exec', args: ['-p', sandboxProfile(settings, base, { home: realpathSync(home), temp: tmpdir() }), ...shell] }
}

export class Hands {
  constructor(settings, { screen = { look, act } } = {}) {
    this.settings = settings
    this.screen = screen
    this.seen = null
    this.running = new Set()
    /** The folder already worked out, when this does the file work for another process (HandsProcess). */
    this.fixed = null
  }

  base(args) { return this.fixed ?? baseFor(this.settings, args?.base ?? {}) }

  writable(args) {
    const base = this.base(args)
    if (!base.write) throw new Refused(`「${base.label}」在这台电脑上是只读的`)
    return base
  }

  /** A path to look at: inside the folder, and not one that holds keys. */
  looked(args) {
    const base = this.base(args), at = within(base.path, args.path)
    if (holdsKeys(at.rel) || (base.whole && homeOff(at.rel))) throw new Refused('这里可能有密钥或登录信息，不给看')
    return { ...at, base }
  }

  async do(op, args = {}) {
    if (!['list', 'read', 'search', 'tree', 'write', 'edit', 'run', 'bytes', 'put', 'look', 'act', 'chats'].includes(op)) throw new Refused('不支持这个操作')
    return this[op](args)
  }

  list(args) {
    const { full, rel, base } = this.looked(args)
    const shown = name => { const path = rel === '.' ? name : `${rel}/${name}`; return !holdsKeys(path) && !(base.whole && homeOff(path)) }
    const names = readdirSync(full, { withFileTypes: true }).filter(e => shown(e.name)).sort((a, b) => a.name.localeCompare(b.name))
    const from = Math.max(0, Math.trunc(Number(args.from) || 0))
    const entries = names.slice(from, from + 300).map(e => {
      const type = e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other'
      let size = 0
      if (type === 'file') try { size = lstatSync(join(full, e.name)).size } catch { /* just gone */ }
      return { name: e.name, type, size }
    })
    return { path: rel, entries, from, more: Math.max(0, names.length - from - entries.length) }
  }

  read(args) {
    const { full, rel, base } = this.looked(args), file = textOf(full), { sha256 } = file, text = base.whole || args.mask === true ? masked(file.text) : file.text
    const lines = text.split('\n'), from = Math.max(1, Math.trunc(Number(args.from) || 1)), count = Math.min(Math.max(1, Math.trunc(Number(args.lines) || 400)), 2000)
    let shown = lines.slice(from - 1, from - 1 + count), part = shown.join('\n')
    if (part.length > 200_000) { part = part.slice(0, 200_000); shown = part.split('\n') }
    return { path: rel, text: part, from, to: Math.min(lines.length, from + shown.length - 1), total: lines.length, sha256, ...(text !== file.text ? { masked: true } : {}) }
  }

  search(args) {
    const { root, full, base } = this.looked(args), query = String(args.query ?? ''), name = String(args.name ?? '').toLowerCase()
    if (!query && !name) throw new Refused('要说清找什么')
    const matches = [], until = Date.now() + 45_000
    let more = false, seen = 0
    const queue = [full]
    while (queue.length && !more) {
      const dir = queue.shift()
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        if (matches.length >= 200 || Date.now() > until || seen > 200_000) { more = true; break }
        const file = join(dir, entry.name), shown = file.slice(root.length + 1).split(/[\\/]/).join('/')
        if (holdsKeys(shown) || (base.whole && homeOff(shown))) continue
        if (entry.isDirectory()) { if (!SKIP.has(entry.name)) queue.push(file); continue }
        if (!entry.isFile()) continue
        seen++
        if (name && !entry.name.toLowerCase().includes(name)) continue
        if (!query) { matches.push({ path: shown }); continue }
        try {
          if (statSync(file).size > 2 * 1024 * 1024) continue
          const bytes = readFileSync(file)
          if (bytes.subarray(0, 4096).includes(0)) continue
          const lines = bytes.toString('utf8').split('\n')
          for (let i = 0; i < lines.length && matches.length < 200; i++) if (lines[i].includes(query)) matches.push({ path: shown, line: i + 1, text: (base.whole || args.mask === true ? masked(lines[i]) : lines[i]).trim().slice(0, 300) })
        } catch { /* unreadable */ }
      }
    }
    return { matches, more }
  }

  /** Every file under a path, for copying it elsewhere: one file, or a folder without what is made again anyway. */
  tree(args) {
    const { root, full, rel, base } = this.looked(args)
    if (!lstatSync(full).isDirectory()) { const info = statSync(full); if (!info.isFile()) throw new Refused('这不是一个普通文件'); return { kind: 'file', path: rel, files: [{ path: rel, size: info.size }], bytes: info.size, more: false } }
    const files = [], queue = [full]
    let bytes = 0, more = false
    while (queue.length && !more) {
      const dir = queue.shift()
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        const file = join(dir, entry.name), path = file.slice(root.length + 1).split(/[\\/]/).join('/')
        if (holdsKeys(path) || (base.whole && homeOff(path))) continue
        if (entry.isDirectory()) { if (!SKIP.has(entry.name)) queue.push(file); continue }
        if (!entry.isFile()) continue
        let size
        try { size = lstatSync(file).size } catch { continue }
        if (files.length >= 2000) { more = true; break }
        files.push({ path, size }); bytes += size
      }
    }
    return { kind: 'dir', path: rel, files, bytes, more }
  }

  write(args) {
    const { full, rel } = within(this.writable(args).path, args.path)
    if (typeof args.text !== 'string' || Buffer.byteLength(args.text) > TEXT_MAX) throw new Refused('内容太大，或者不是文字')
    if (existsSync(full)) {
      const now = textOf(full).sha256
      if (!args.expected) throw new Refused('文件已经在了：先 computer_read，带上读到的 sha256 再写')
      if (args.expected !== now) throw new Refused('文件在你读过之后变了：先重新读一遍，再决定怎么写')
    } else if (args.expected) throw new Refused('文件不在了：先看一眼再决定')
    const bytes = Buffer.from(args.text, 'utf8')
    save(full, bytes)
    return { path: rel, size: bytes.length, sha256: sha(bytes) }
  }

  edit(args) {
    const { full, rel } = within(this.writable(args).path, args.path), { text } = textOf(full)
    const before = String(args.old ?? ''), after = String(args.new ?? '')
    if (!before) throw new Refused('old 不能是空的')
    const count = text.split(before).length - 1
    if (count === 0) throw new Refused('文件里没有这段文字：先重新读一遍，照原样写 old')
    if (count > 1 && args.all !== true) throw new Refused(`这段文字出现了 ${count} 次：多写几行让它只对上一处，或者传 all`)
    const bytes = Buffer.from(args.all === true ? text.split(before).join(after) : text.replace(before, () => after), 'utf8')
    save(full, bytes)
    return { path: rel, count: args.all === true ? count : 1, sha256: sha(bytes) }
  }

  run(args) {
    const base = this.writable(args), { full } = within(base.path, args.path), command = String(args.command ?? '')
    if (!command.trim()) throw new Refused('没有命令')
    if (!commandsAllowed(this.settings)) throw new Refused('这台电脑现在只允许读写文件，不允许跑命令。要跑命令，请用户在「助理设置 → 电脑」里把它改成「不限制」，并在那台电脑上点同意')
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 60_000, 1000), 600_000)
    // Windows takes only so much on one command line, and the command is on it twice over.
    if (WINDOWS && command.length > 8000) throw new Refused('命令太长：先用 computer_write 写成脚本文件，再跑那个文件')
    const root = process.env.SystemRoot || 'C:\\Windows'
    let how = WINDOWS
      ? { file: join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n$OutputEncoding=[Console]::OutputEncoding\n${command}\n$dshOk=$?\nif($LASTEXITCODE){exit $LASTEXITCODE}\nif(-not $dshOk){exit 1}`, 'utf16le').toString('base64')] }
      : { file: '/bin/sh', args: ['-c', command] }
    if (this.settings.value.level !== 'full' && MAC) how = sandboxed(this.settings, base.path, [how.file, ...how.args])
    return new Promise(done => {
      const child = start(how.file, how.args, { cwd: full, env: childEnv(searchPath(this.settings.value.path)) })
      this.running.add(child)
      child.stdin.on('error', () => {}); child.stdin.end()
      let out = '', err = '', cut = false, timedOut = false
      const keep = (text, part) => { const all = text + part; if (all.length > OUT_MAX) { cut = true; return all.slice(0, OUT_MAX / 2) + '\n…\n' + all.slice(-OUT_MAX / 2) } return all }
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
      child.stdout.on('data', p => { out = keep(out, p) }); child.stderr.on('data', p => { err = keep(err, p) })
      const timer = setTimeout(() => { timedOut = true; killTree(child) }, timeoutMs)
      child.once('error', error => { err = keep(err, String(error.message)) })
      child.once('close', code => { clearTimeout(timer); this.running.delete(child); done({ code: code ?? -1, out: out.replace(/^\ufeff/, ''), err, cut, timedOut }) })
    })
  }

  bytes(args) {
    const { full, base } = this.looked(args), most = Math.min(PIECE, Number(args.length) > 0 ? Math.trunc(args.length) : PIECE)
    if (base.whole || args.mask === true) {
      // A text goes with its keys taken out, like when it is read; anything else goes as it is.
      let text = null
      try { text = textOf(full).text } catch { /* not text */ }
      if (text !== null) { const out = masked(text), bytes = Buffer.from(out, 'utf8'), from = Number(args.offset) || 0; return { size: bytes.length, data: bytes.subarray(from, from + most).toString('base64'), ...(out !== text ? { masked: true } : {}) } }
    }
    // Looked at before it is opened: opening a pipe would wait for ever.
    if (!statSync(full).isFile()) throw new Refused('这不是一个普通文件')
    const handle = openSync(full, 'r')
    try {
      const info = fstatSync(handle)
      if (info.size > FILE_MAX) throw new Refused('文件超过 2 GB')
      if (Number.isSafeInteger(args.expectSize) && args.expectSize !== info.size) throw new Refused('文件在读取时变了，再试一次')
      const buffer = Buffer.alloc(Math.min(most, Math.max(0, info.size - (Number(args.offset) || 0))))
      const read = readSync(handle, buffer, 0, buffer.length, Number(args.offset) || 0)
      return { size: info.size, data: buffer.subarray(0, read).toString('base64') }
    } finally { closeSync(handle) }
  }

  put(args) {
    const { full, rel } = within(this.writable(args).path, args.path), id = String(args.id ?? '')
    if (!/^[a-f0-9]{16}$/.test(id) || !Number.isSafeInteger(args.size) || args.size < 0 || args.size > FILE_MAX) throw new Refused('文件清单无效')
    const temp = join(tmpdir(), `dshc-put-${id}`)
    if (args.offset === 0) {
      // What a broken-off copy left behind.
      for (const name of readdirSync(tmpdir())) if (name.startsWith('dshc-put-')) try { if (Date.now() - statSync(join(tmpdir(), name)).mtimeMs > 6 * 3600_000) rmSync(join(tmpdir(), name), { force: true }) } catch { /* just gone */ }
      writeFileSync(temp, '', { mode: 0o600 })
    }
    if (!existsSync(temp) || statSync(temp).size !== args.offset) throw new Refused('文件分块的次序不对')
    const piece = Buffer.from(String(args.data ?? ''), 'base64'), handle = openSync(temp, 'r+')
    try { writeSync(handle, piece, 0, piece.length, args.offset) } finally { closeSync(handle) }
    if (args.offset + piece.length < args.size) return { path: rel, done: false }
    try {
      if (fileSum(temp) !== args.sha256) throw new Refused('文件在路上变了，再试一次')
      saveFrom(full, temp)
    } finally { rmSync(temp, { force: true }) }
    return { path: rel, done: true }
  }

  /** The person's conversations with the agents here, when the person turned that on at this computer. */
  chats(args) {
    if (this.settings.value.chats !== true) throw new Refused('这台电脑没有打开「AI 对话记录」。请用户在「助理设置 → 电脑」里打开，并在那台电脑上点同意')
    return chats(args)
  }

  screenOn() { if (this.settings.value.screen !== true) throw new Refused('这台电脑没有打开「看屏幕和操作」。请用户在「助理设置 → 电脑」里打开，并在那台电脑上点同意') }

  async look() {
    this.screenOn()
    this.seen = await this.screen.look()
    const { scale, ...picture } = this.seen
    return picture
  }

  async act(args) {
    this.screenOn()
    if (String(args.text ?? '').length > 4000) throw new Refused('一次最多输入 4000 个字')
    const scale = this.seen?.scale ?? 1, real = v => v === undefined || v === null ? undefined : Number(v) * scale
    if (['click', 'double', 'right', 'move', 'drag'].includes(args.op) && !this.seen) throw new Refused('先 computer_look 看一眼屏幕，再按那张图上的坐标操作')
    await this.screen.act({ op: args.op, x: real(args.x), y: real(args.y), toX: real(args.toX), toY: real(args.toY), text: args.text, amount: args.amount })
    return { done: true }
  }

  stop() { for (const child of this.running) killTree(child) }
}

// ---------------------------------------------------------------- the file work, in processes of its own

const MAIN = fileURLToPath(new URL('./main.mjs', import.meta.url))
const FILE_OPS = new Set(['list', 'read', 'search', 'tree', 'write', 'edit', 'bytes', 'put', 'chats']), HELPERS = 3, IDLE_MS = 120_000
const LIMIT = { search: 80_000, tree: 80_000, chats: 85_000 }, LIMIT_MS = 45_000

/** In a helper: one request after the other, each with its folder worked out by the program itself. */
export function serveHands() {
  // What may be looked at was checked by the program itself before it asked.
  const hands = new Hands({ value: { chats: true } })
  process.on('message', ({ id, op, args, base }) => {
    hands.fixed = base
    let reply
    try { if (!FILE_OPS.has(op)) throw new Refused('不支持这个操作'); reply = { id, ok: true, data: hands[op](args) } } catch (error) { reply = { id, ok: false, error: String(error?.message ?? error), code: error?.code, refused: error instanceof Refused } }
    process.send(reply)
  })
  process.on('disconnect', () => process.exit(0))
}

/**
 * The same work as Hands. Files are read and written by a few helpers: a folder the system holds back (its own question
 * waiting on the screen, a drive that does not answer) makes one helper hang, and that one is ended. The program goes on.
 */
export class HandsProcess {
  constructor(settings, { limitMs, command = [MAIN, 'hands'], env = process.env, ...options } = {}) {
    this.settings = settings
    this.here = new Hands(settings, options)
    this.limitMs = limitMs
    this.command = command
    this.env = env
    this.helpers = new Set()
    this.waiting = []
    this.count = 0
    this.closed = false
  }

  get running() { return this.here.running }

  async do(op, args = {}) {
    if (!FILE_OPS.has(op)) return this.here.do(op, args)
    if (op === 'chats' && this.settings.value.chats !== true) return this.here.chats(args)
    const base = op === 'chats' ? null : ['write', 'edit', 'put'].includes(op) ? this.here.writable(args) : this.here.base(args)
    return new Promise((done, fail) => { this.waiting.push({ op, args, base, done, fail }); this.next() })
  }

  next() {
    if (this.closed || !this.waiting.length) return
    let helper = [...this.helpers].find(h => !h.job)
    if (!helper && this.helpers.size < HELPERS) helper = this.open()
    if (!helper) return
    const job = helper.job = { ...this.waiting.shift(), id: ++this.count }
    clearTimeout(helper.idle)
    job.timer = setTimeout(() => this.end(helper, '这一步在那台电脑上卡住了。屏幕上可能有系统的弹窗在问能不能访问这个文件夹：在那台电脑上点「允许」，再试一次'), this.limitMs ?? LIMIT[job.op] ?? LIMIT_MS)
    helper.child.send({ id: job.id, op: job.op, args: job.args, base: job.base }, error => { if (error) this.end(helper, '这一步没做成，再试一次') })
    this.next()
  }

  open() {
    const child = fork(this.command[0], this.command.slice(1), { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, env: this.env }), helper = { child, job: null, idle: null }
    this.helpers.add(helper)
    child.on('message', reply => {
      const { job } = helper
      if (!job || reply.id !== job.id) return
      clearTimeout(job.timer)
      helper.job = null
      helper.idle = setTimeout(() => this.end(helper), IDLE_MS); helper.idle.unref?.()
      if (reply.ok) job.done(reply.data)
      else job.fail(Object.assign(reply.refused ? new Refused(reply.error) : new Error(reply.error), reply.code ? { code: reply.code } : {}))
      this.next()
    })
    child.on('error', () => this.end(helper, '这一步没做成，再试一次'))
    child.on('exit', () => this.end(helper, '这一步没做成，再试一次'))
    return helper
  }

  end(helper, why) {
    if (!this.helpers.delete(helper)) return
    clearTimeout(helper.idle); clearTimeout(helper.job?.timer)
    helper.child.kill('SIGKILL')
    helper.job?.fail(new Refused(why ?? '这一步没做成，再试一次'))
    this.next()
  }

  stop() { this.here.stop() }

  close() { this.closed = true; this.stop(); for (const helper of [...this.helpers]) this.end(helper, '这台电脑上的程序正在停下') }
}
