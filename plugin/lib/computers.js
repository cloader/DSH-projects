/**
 * v4 (2026-12-02): the owner's own computers as places where a task runs. The record, the assistants and the boards stay
 * here; a small program on each computer (plugin/computer) dials in through the device entrance, waits for work, and does
 * it there with that computer's own agents, files and sign-ins. Nothing dials into a computer (the shape of Multica's
 * daemon, Raft Computer and Claude Code's Remote Control).
 *
 * This side pairs a computer with a one-time code, keeps only a digest of its key, hands out work and takes back what
 * happened. What may be touched on a computer (which folders, whether commands run freely) is decided on that computer:
 * nothing here can widen it.
 */
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { plainError } from '../computer/paths.mjs'

const HUB_ID = 'hub'
/** This machine, as a place to read from. */
export const HOST = 'host'
/** A wait for work is held open this long; a computer silent for GONE_MS counts as offline. */
const HOLD_MS = 25_000
const GRACE_MS = 20_000
/** A run whose computer stays away longer than this is given up. */
const LOST_MS = 5 * 60_000
const PAIR_MS = 15 * 60_000
const PAIR_FAILURES = 10
/** Computers asking to be let in: at most this many waiting, and this many asked in an hour (anyone may ask). */
const JOINS_WAITING = 3
const JOINS_HOUR = 20
/** No letters or digits that look alike. */
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export const COMPUTER_PLATFORMS = { darwin: 'Mac', win32: 'Windows', linux: 'Linux' }
export const COMPUTER_LEVELS = ['folder', 'full']
/** What the page may say it is open on, and how long that counts. */
export const OWNER_DEVICES = { ...COMPUTER_PLATFORMS, phone: '手机' }
const HERE_MS = 10 * 60_000
/** What a computer may report as one of its own agents. */
export const COMPUTER_EXECUTORS = ['codex', 'claude']
const MAX_ITEMS = 20

const digest = value => createHash('sha256').update(value).digest()
const text = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : ''

/** The computer a task's next round runs on: its own choice, else the project's default, else this machine (null). */
export function placeOf(project, key) {
  if (!key?.startsWith('w:')) return null
  const own = project.threads?.get(key.slice(2))?.computer
  return own !== undefined ? own : project.defaultComputer ?? null
}

/** Said to a round that takes up one its computer had ended in the middle, or ''. */
export function cutNotice(project, key) {
  const last = project.turns?.get(key)
  return last?.cut ? `## 上一轮没做完就断了\n${last.error}。不是你做错了什么。断的时候正在跑的命令已经停下，可能只做了一半。先看文件和任务卡现在到哪一步，再把没做完的做完；断在半路的那一步要重做。不要把「断了」当成结果交上来。` : ''
}

/** What a computer says about itself, cut to the known fields and sizes. */
export function cleanInfo(raw) {
  const info = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const executors = {}
  for (const id of COMPUTER_EXECUTORS) {
    const one = info.executors?.[id]
    if (!one || typeof one !== 'object') continue
    const models = Array.isArray(one.models) ? one.models.slice(0, 40).map(m => text(m, 80)).filter(m => /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]*$/.test(m)) : []
    executors[id] = { version: text(one.version, 60), ...(models.length ? { models } : {}), ...(typeof one.limited === 'boolean' ? { limited: one.limited } : {}) }
  }
  const folders = (Array.isArray(info.folders) ? info.folders : []).slice(0, 50).map(f => ({
    id: text(f?.id, 40), label: text(f?.label, 80), path: text(f?.path, 400), write: f?.write === true, ...(f?.whole === true ? { whole: true } : {}),
  })).filter(f => /^[a-z0-9_-]{1,40}$/.test(f.id))
  return {
    version: text(info.version, 40), platform: Object.hasOwn(COMPUTER_PLATFORMS, info.platform) ? info.platform : 'linux',
    system: text(info.system, 80), level: COMPUTER_LEVELS.includes(info.level) ? info.level : 'folder',
    commands: info.commands === true, screen: info.screen === true, chats: info.chats === true, update: info.update === true, paused: info.paused === true, executors, folders,
  }
}

export class Computers {
  constructor({ hubStore, now = Date.now, holdMs = HOLD_MS, graceMs = GRACE_MS, lostMs = LOST_MS, logger, sweepMs = 10_000 }) {
    Object.assign(this, { hubStore, now, holdMs, graceMs, lostMs, logger })
    /** Computer id → its record: { id, name, platform, hash, addedAt, paused, info }. Removed ones are gone. */
    this.records = new Map()
    /** Computer id → its live link: { info, seenAt, waiter, outbox, online }. */
    this.links = new Map()
    /** Run id → a task's round going on there. */
    this.runs = new Map()
    /** Item id → a request waiting for its answer. */
    this.asked = new Map()
    this.pairings = []
    this.failures = []
    /** Computers that asked to be let in: { id, hash, digits, name, platform, system, at, expiresAt, state }. */
    this.joins = []
    this.joinTimes = []
    this.host = null
    /** Called with a computer's id when it can take work (came online, or was resumed). */
    this.onReady = null
    /** Set by the executor code: what a run's project tools and files do. */
    this.handlers = null
    /** Set by computer-look.js: what an AI on one of the owner's computers may look at. */
    this.looker = null
    for (const event of hubStore.get(HUB_ID)?.events ?? []) this.apply(event)
    this.timer = setInterval(() => this.sweep(), sweepMs)
    this.timer.unref?.()
  }

  // ------------------------------------------------------------ records

  apply(event) {
    const record = this.records.get(event.computerId)
    if (event.type === 'computer.added') {
      this.records.set(event.computerId, { id: event.computerId, name: event.name, platform: event.platform, hash: Buffer.from(event.keySha256, 'hex'), addedAt: event.at ?? 0, paused: false, open: event.open !== false, look: false, info: null })
    } else if (record === undefined) { /* about a computer since removed */ }
    else if (event.type === 'computer.renamed') record.name = event.name
    else if (event.type === 'computer.paused') record.paused = event.paused === true
    else if (event.type === 'computer.open') record.open = event.open === true
    else if (event.type === 'computer.look') record.look = event.look === true
    else if (event.type === 'computer.info') record.info = cleanInfo(event.info)
    else if (event.type === 'computer.removed') this.records.delete(event.computerId)
  }

  append(event) {
    const done = this.hubStore.append(HUB_ID, event)
    this.apply(done ?? event)
    return done
  }

  // ------------------------------------------------------------ where the owner is

  /** The owner is using the page on this kind of device now. */
  ownerHere({ platform }) {
    if (!Object.hasOwn(OWNER_DEVICES, platform)) throw new Error('不认识这种设备')
    const before = this.here()?.computer?.id
    this.ownerAt = { platform, at: this.now() }
    if (this.here()?.computer?.id !== before) this.hubStore.touch?.()
    return { ok: true }
  }

  /** Where the owner is, when that is known: the kind of device, and which of the owner's computers it is when only one fits. */
  here() {
    if (!this.ownerAt || this.now() - this.ownerAt.at > HERE_MS) return null
    const { platform } = this.ownerAt, all = [...this.records.values()].filter(c => c.platform === platform), on = all.filter(c => this.connected(c.id))
    return { platform, kind: OWNER_DEVICES[platform], computer: on.length === 1 ? on[0] : all.length === 1 ? all[0] : null, names: all.map(c => c.name) }
  }

  get(id) { return id === HOST && this.host ? this.host : this.records.get(id) }
  any() { return this.records.size > 0 }

  /** May this project's tasks look at that computer? Open to every project, or chosen for this one. This machine always. */
  allows(project, id) { return id === HOST ? Boolean(this.host) : this.records.get(id)?.open === true || project.computers?.has(id) === true }

  /** A computer by id, by its name or by what kind it is ("mac", "windows") when only one of that kind is there. */
  find(ref) {
    const wanted = String(ref ?? '').trim().toLowerCase()
    if (!wanted) return undefined
    const all = [...this.records.values(), ...(this.host ? [this.host] : [])]
    const exact = all.find(c => c.id === ref || c.name.toLowerCase() === wanted)
    if (exact) return exact
    const kind = all.filter(c => (COMPUTER_PLATFORMS[c.platform] ?? '').toLowerCase() === wanted)
    return kind.length === 1 ? kind[0] : undefined
  }

  uniqueName(name, except) {
    const taken = new Set([...this.records.values()].filter(c => c.id !== except).map(c => c.name.toLowerCase()))
    let out = name
    for (let n = 2; taken.has(out.toLowerCase()); n++) out = `${name} ${n}`
    return out
  }

  // ------------------------------------------------------------ pairing and keys

  /** The owner adds a computer: a code that works once, for a quarter of an hour. Only its digest is kept. */
  createPairing() {
    const now = this.now()
    this.pairings = this.pairings.filter(p => p.expiresAt > now).slice(-4)
    this.failures = []
    const letters = [...randomBytes(8)].map(b => CODE_LETTERS[b % CODE_LETTERS.length]).join('')
    const code = `${letters.slice(0, 4)}-${letters.slice(4)}`
    this.pairings.push({ hash: digest(code), expiresAt: now + PAIR_MS })
    return { code, expiresAt: now + PAIR_MS }
  }

  /** A computer presents the code and gets its own key. Wrong codes are counted; too many close the door until a new code is made. */
  pair({ code, name, platform, system } = {}) {
    const now = this.now()
    this.failures = this.failures.filter(at => now - at < PAIR_MS)
    if (this.failures.length >= PAIR_FAILURES) throw new Error('试错太多次了，在页面上重新生成一个代码')
    const given = digest(String(code ?? '').trim().toUpperCase())
    const at = this.pairings.findIndex(p => p.expiresAt > now && timingSafeEqual(p.hash, given))
    if (at < 0) { this.failures.push(now); throw new Error('代码不对，或者已经过期、用过了。在页面上重新生成一个') }
    this.pairings.splice(at, 1)
    return this.admit({ name, platform, system })
  }

  /** A new computer gets its key. Only a digest of it stays here. */
  admit({ name, platform, system }) {
    const kind = Object.hasOwn(COMPUTER_PLATFORMS, platform) ? platform : 'linux'
    const computerId = 'pc_' + randomBytes(6).toString('hex'), key = 'dshc_' + randomBytes(32).toString('base64url')
    const shown = this.uniqueName(text(name, 40) || COMPUTER_PLATFORMS[kind])
    this.append({ type: 'computer.added', computerId, name: shown, platform: kind, system: text(system, 80), keySha256: digest(key).toString('hex'), to: [] })
    return { computerId, key, name: shown }
  }

  /**
   * A computer asks to be let in without a code: it shows four digits, the owner sees the same four on the page and says
   * yes. Anyone may ask, so only a few wait at a time, and nothing is given before the owner's yes.
   */
  join({ name, platform, system } = {}) {
    const now = this.now()
    this.joins = this.joins.filter(j => j.expiresAt > now)
    this.joinTimes = this.joinTimes.filter(at => now - at < 3600_000)
    if (this.joins.filter(j => j.state === 'waiting').length >= JOINS_WAITING || this.joinTimes.length >= JOINS_HOUR) throw new Error('现在等着同意的电脑太多了，过一会儿再试')
    const kind = Object.hasOwn(COMPUTER_PLATFORMS, platform) ? platform : 'linux', secret = randomBytes(24).toString('base64url')
    const one = { id: 'j_' + randomBytes(6).toString('hex'), hash: digest(secret), digits: String(randomInt(0, 10_000)).padStart(4, '0'), name: text(name, 40) || COMPUTER_PLATFORMS[kind], platform: kind, system: text(system, 80), at: now, expiresAt: now + PAIR_MS, state: 'waiting' }
    this.joins.push(one);this.joinTimes.push(now)
    this.hubStore.touch?.()
    return { joinId: one.id, secret, digits: one.digits, expiresAt: one.expiresAt }
  }

  /** It asks whether it was let in. Its key is made then, and handed over once, only to who holds the secret. */
  joined({ joinId, secret } = {}) {
    const given = digest(String(secret ?? '')), one = this.joins.find(j => j.id === joinId && j.expiresAt > this.now() && timingSafeEqual(j.hash, given))
    if (!one) return { state: 'gone' }
    if (one.state === 'waiting') return { state: 'waiting' }
    this.joins = this.joins.filter(j => j !== one)
    if (one.state !== 'yes') return { state: 'refused' }
    const got = this.admit(one)
    if (one.look) this.setLook({ computerId: got.computerId, look: true })
    return { state: 'in', ...got }
  }

  /** The owner's answer, on the page; `look`: its AI may look at the other computers and the projects from the start. */
  answerJoin({ joinId, yes, look }) {
    const one = this.joins.find(j => j.id === joinId && j.state === 'waiting' && j.expiresAt > this.now())
    if (!one) throw new Error('它已经不在等了，在那台电脑上再跑一次')
    one.state = yes === true ? 'yes' : 'no'
    one.look = yes === true && look === true
    this.hubStore.touch?.()
    return { ok: true }
  }

  /** For the page: who is asking. */
  joinsView() { return this.joins.filter(j => j.state === 'waiting' && j.expiresAt > this.now()).map(j => ({ id: j.id, name: j.name, kind: COMPUTER_PLATFORMS[j.platform], system: j.system, digits: j.digits, at: j.at })) }

  authenticate(header) {
    const match = /^Bearer (dshc_[A-Za-z0-9_-]{20,100})$/.exec(header || '')
    if (!match) return null
    const hash = digest(match[1])
    return [...this.records.values()].find(c => timingSafeEqual(c.hash, hash)) ?? null
  }

  // ------------------------------------------------------------ the owner's hand

  /** This machine as one more place to read from: `hands` looks, `folders` are the ones listed in its own settings. */
  setHost({ name, hands, folders }) { this.host = { id: HOST, name, platform: 'linux', hands, folders } }

  owned(id) {
    const record = this.records.get(id)
    if (record === undefined) throw new Error('没有这台电脑')
    return record
  }

  rename({ computerId, name }) {
    const record = this.owned(computerId), wanted = text(name, 40)
    if (!wanted) throw new Error('电脑名不能为空')
    const next = this.uniqueName(wanted, computerId)
    if (next !== record.name) this.append({ type: 'computer.renamed', computerId, name: next, to: [] })
    return { ok: true, name: next }
  }

  /** The key stops working at once; whatever was running there is told to stop. */
  remove({ computerId }) {
    this.owned(computerId)
    this.stopRuns(computerId, '这台电脑已移除')
    const link = this.links.get(computerId)
    link?.waiter?.give([])
    this.append({ type: 'computer.removed', computerId, to: [] })
    this.links.delete(computerId)
    return { ok: true }
  }

  /** Open to every project's tasks, or only to the projects that chose it. */
  setOpen({ computerId, open }) {
    const record = this.owned(computerId)
    if (record.open === (open === true)) return { ok: true, unchanged: true }
    this.append({ type: 'computer.open', computerId, open: open === true, to: [] })
    return { ok: true, open: open === true }
  }

  /** May the AI the owner uses on that computer look at the other computers and the projects (computer-look.js)? */
  setLook({ computerId, look }) {
    const record = this.owned(computerId)
    if (record.look === (look === true)) return { ok: true, unchanged: true }
    this.append({ type: 'computer.look', computerId, look: look === true, to: [] })
    return { ok: true, look: look === true }
  }

  /** What such an AI asks for; only when the owner turned it on for that computer. */
  async look(computer, body) {
    if (this.records.get(computer.id)?.look !== true) throw new Error('这台电脑上的 AI 现在不能看别的电脑和项目。请用户在网页「助理设置 → 电脑」里，把这台的「它上面的 AI 能看其他电脑和项目」打开')
    if (!this.looker) throw new Error('总台还没准备好，稍后再试')
    this.link(computer.id)
    return { data: await this.looker(computer, body ?? {}) }
  }

  /** Pausing stops what runs there now and hands out nothing new; resuming wakes what waited. */
  setPaused({ computerId, paused }) {
    const record = this.owned(computerId)
    if (record.paused === (paused === true)) return { ok: true, unchanged: true }
    this.append({ type: 'computer.paused', computerId, paused: paused === true, to: [] })
    if (paused === true) this.stopRuns(computerId, `「${this.records.get(computerId).name}」已暂停，恢复后会接着做`, { lost: true })
    else if (this.ready(computerId)) this.onReady?.(computerId)
    return { ok: true, paused: paused === true }
  }

  /**
   * Things only the person at the computer may decide. The computer puts up its own dialog; the answer is what was chosen
   * there. Nothing the page sends is a permission by itself.
   */
  askThere({ computerId, what }) {
    this.owned(computerId)
    const op = what?.op
    if (!['add_folder', 'remove_folder', 'level_full', 'level_folder', 'screen_on', 'screen_off', 'chats_on', 'chats_off', 'look_on', 'update'].includes(op)) throw new Error('不支持这个操作')
    if (!this.connected(computerId)) throw new Error('这台电脑现在没连上')
    const link = this.link(computerId)
    if (link.asking) throw new Error('这台电脑上还有一个窗口等着回答')
    link.asking = { op, at: this.now() }; link.answered = null
    this.hubStore.touch?.()
    // The dialog can stay open for minutes: the page watches for the outcome instead of holding its request open.
    const done = this.request(computerId, 'ask', { op, ...(what.folderId ? { folderId: text(what.folderId, 40) } : {}), ...(what.task ? { task: text(what.task, 40) } : {}), ...(what.why ? { why: text(what.why, 60) } : {}), ...(what.path ? { path: text(what.path, 300) } : {}) }, { timeoutMs: 180_000 }).then(answer => {
      link.asking = null
      link.answered = { op, at: this.now(), done: answer.ok && answer.data?.done === true, ...(answer.ok ? {} : { error: answer.error === 'timeout' ? '那台电脑上没有人回答' : answer.error === 'offline' ? '这台电脑没连上' : text(answer.error, 300) }) }
      if (answer.ok && answer.data?.info) this.learn(computerId, answer.data.info)
      this.hubStore.touch?.()
      return link.answered
    })
    return { ok: true, done }
  }

  // ------------------------------------------------------------ the link

  link(id) {
    let link = this.links.get(id)
    if (link === undefined) this.links.set(id, link = { info: null, seenAt: 0, waiter: null, outbox: [], online: false })
    return link
  }

  /** What was last known about a computer: live when it is connected, else what it said before. */
  info(id) { return id === HOST && this.host ? { folders: this.host.folders, executors: {}, level: 'folder', commands: false, screen: false, paused: false } : this.links.get(id)?.info ?? this.records.get(id)?.info ?? null }

  connected(id) {
    const link = this.links.get(id)
    return link !== undefined && this.records.has(id) && (link.waiter !== null || this.now() - link.seenAt < this.holdMs + this.graceMs)
  }

  /** Can it take work now? */
  ready(id) { return this.connected(id) && this.records.get(id)?.paused !== true && this.info(id)?.paused !== true }

  /** Why a task cannot go to its computer now, or null. */
  waiting(project, key) {
    const place = placeOf(project, key)
    if (place === null) return null
    const record = this.records.get(place)
    if (record === undefined) return { computerId: place, name: null, why: 'removed' }
    if (!this.connected(place)) return { computerId: place, name: record.name, why: 'offline' }
    if (!this.ready(place)) return { computerId: place, name: record.name, why: 'paused' }
    return null
  }

  /** Said to DSH's own executor with each wake of a task placed on a computer. */
  note(project, key) { return this.noteText ? this.noteText(project, key) : '' }

  learn(id, raw) {
    const info = cleanInfo(raw), link = this.link(id), record = this.records.get(id)
    link.info = info
    // Kept across restarts of this side, so the choices are still there while the computer is away.
    if (record && JSON.stringify(record.info) !== JSON.stringify(info)) this.append({ type: 'computer.info', computerId: id, info, to: [] })
    this.hubStore.touch?.()
  }

  /** The computer's wait for work. Items stay until it says it has them, so a dropped answer loses nothing. */
  poll(computer, body, signal) {
    const link = this.link(computer.id), was = this.ready(computer.id)
    link.seenAt = this.now()
    if (body?.info) this.learn(computer.id, body.info)
    const acked = new Set(Array.isArray(body?.ack) ? body.ack.slice(0, 200) : [])
    if (acked.size) {
      for (const item of link.outbox) if (acked.has(item.id) && item.kind === 'run') { const run = this.runs.get(item.run); if (run) run.acked = true }
      link.outbox = link.outbox.filter(item => !acked.has(item.id))
    }
    const alive = new Set(Array.isArray(body?.runs) ? body.runs.slice(0, 50) : [])
    for (const run of [...this.runs.values()]) if (run.computerId === computer.id) {
      if (alive.has(run.id)) run.seenAt = this.now()
      // It had the run and does not know it any more: the program there was restarted in the middle.
      else if (run.acked && !link.outbox.some(i => i.run === run.id)) this.finish(run, { ok: false, error: `「${computer.name}」上的程序重启了，会接着做`, lost: true })
    }
    // A round this side has ended (it was restarted itself, or gave it up): it stops there before anything new begins.
    for (const id of alive) if (typeof id === 'string' && !this.runs.has(id) && !link.outbox.some(i => i.run === id)) link.outbox.unshift({ id: 'c_' + randomUUID(), kind: 'cancel', run: id.slice(0, 80) })
    // One wait at a time: an older open one is let go.
    link.waiter?.give([])
    link.online = true
    if (!was && this.ready(computer.id)) queueMicrotask(() => { if (this.ready(computer.id)) this.onReady?.(computer.id) })
    if (!was) this.hubStore.touch?.()
    // Just (re)connected: answered at once, so it knows it is through.
    if (link.outbox.length || body?.hello === true) return { items: link.outbox.slice(0, MAX_ITEMS), paused: this.records.get(computer.id)?.paused === true, name: this.records.get(computer.id)?.name }
    return new Promise(resolve => {
      const waiter = { give: items => {
        clearTimeout(timer);signal?.removeEventListener('abort', release)
        if (link.waiter === waiter) { link.waiter = null;link.seenAt = this.now() }
        resolve({ items, paused: this.records.get(computer.id)?.paused === true, name: this.records.get(computer.id)?.name })
      } }
      const release = () => waiter.give([])
      const timer = setTimeout(release, this.holdMs)
      timer.unref?.()
      signal?.addEventListener('abort', release, { once: true })
      link.waiter = waiter
    })
  }

  send(id, item) {
    const link = this.link(id)
    link.outbox.push(item)
    link.waiter?.give(link.outbox.slice(0, MAX_ITEMS))
  }

  /** Ask a computer one thing and wait for the answer. Not being able to is an answer, not an error. */
  async request(id, op, args = {}, { timeoutMs = 60_000 } = {}) {
    if (id === HOST && this.host) {
      // This machine itself, to look at: the project's own folder here and the folders its owner listed.
      if (!['list', 'read', 'search', 'tree', 'bytes'].includes(op)) return { ok: false, error: '这台机器只能看' }
      try { return { ok: true, data: await this.host.hands.do(op, args) } } catch (error) { return { ok: false, error: text(plainError(error, args.path), 2000) } }
    }
    if (!this.records.has(id)) return { ok: false, error: 'removed' }
    if (!this.connected(id)) return { ok: false, error: 'offline' }
    if (op !== 'ask' && !this.ready(id)) return { ok: false, error: 'paused' }
    const item = { id: 'q_' + randomUUID(), kind: 'request', op, args }
    return new Promise(resolve => {
      const settle = value => { clearTimeout(timer);this.asked.delete(item.id);resolve(value) }
      const timer = setTimeout(() => {
        const link = this.links.get(id)
        if (link) link.outbox = link.outbox.filter(i => i.id !== item.id)
        settle({ ok: false, error: 'timeout' })
      }, timeoutMs)
      timer.unref?.()
      this.asked.set(item.id, { computerId: id, settle })
      this.send(id, item)
    })
  }

  /** Only the computer that was asked may answer. */
  result(computer, body) {
    const pending = typeof body?.id === 'string' ? this.asked.get(body.id) : undefined
    if (!pending || pending.computerId !== computer.id) return { accepted: false }
    this.link(computer.id).seenAt = this.now()
    pending.settle(body.ok === true ? { ok: true, data: body.data } : { ok: false, error: text(body.error, 2000) || '没有做成' })
    return { accepted: true }
  }

  // ------------------------------------------------------------ runs

  /** Start one round of a task on a computer. `on` gets what happens there; `done` settles with { output } or rejects. */
  startRun(computerId, { projectId, key, job, context, on }) {
    const id = 'r_' + randomUUID()
    let resolve, reject
    const done = new Promise((yes, no) => { resolve = yes;reject = no })
    const run = { id, computerId, projectId, key, context, on, next: 0, acked: false, seenAt: this.now(), startedAt: this.now(), resolve, reject, over: false }
    this.runs.set(id, run)
    this.send(computerId, { id: 'i_' + randomUUID(), kind: 'run', run: id, job })
    this.hubStore.touch?.()
    return { id, done, cancel: (reason, options) => this.cancel(run, reason, options) }
  }

  /** `lost`: not the task's doing (paused, out of reach), so it is taken up again when the computer can take work. */
  cancel(run, reason, { lost = false } = {}) {
    if (run.over) return
    const link = this.link(run.computerId)
    const waitingItem = link.outbox.find(i => i.kind === 'run' && i.run === run.id)
    link.outbox = link.outbox.filter(i => i !== waitingItem)
    this.send(run.computerId, { id: 'i_' + randomUUID(), kind: 'cancel', run: run.id })
    this.finish(run, { ok: false, error: reason || '这一轮停下了', lost })
  }

  stopRuns(computerId, reason, options) { for (const run of [...this.runs.values()]) if (run.computerId === computerId) this.cancel(run, reason, options) }

  finish(run, result) {
    if (run.over) return
    run.over = true
    this.runs.delete(run.id)
    this.hubStore.touch?.()
    if (result.ok) run.resolve({ output: typeof result.output === 'string' ? result.output : '' })
    else run.reject(Object.assign(new Error(result.error || '没有做成'), { started: result.started === true, lost: result.lost === true }))
  }

  mine(computer, runId) {
    const run = this.runs.get(runId)
    return run !== undefined && run.computerId === computer.id ? run : null
  }

  /** What a round did, in order; what was already taken is skipped, so a repeated send is harmless. */
  events(computer, body) {
    const run = this.mine(computer, body?.run)
    if (!run) return { known: false }
    this.link(computer.id).seenAt = run.seenAt = this.now()
    const list = Array.isArray(body.events) ? body.events.slice(0, 500) : [], from = Number.isSafeInteger(body.from) ? body.from : 0
    for (let i = Math.max(0, run.next - from); i < list.length; i++) {
      run.next = from + i + 1
      const event = list[i]
      if (!event || typeof event !== 'object') continue
      if (event.t === 'done') { this.finish(run, { ok: event.ok === true, output: event.output, error: text(event.error, 4000).replace(/^这台电脑/, `「${computer.name}」`), started: event.started === true, lost: event.lost === true }); return { known: false, next: run.next } }
      try { run.on?.(event) } catch (error) { this.logger?.warn?.('mira-projects: a report from a computer was not taken', error) }
    }
    return { known: true, next: run.next }
  }

  /** A project tool called by the agent of a round that is going on there. */
  async tool(computer, body) {
    const run = this.mine(computer, body?.run)
    if (!run) return { known: false, error: '这一轮已经结束' }
    this.link(computer.id).seenAt = run.seenAt = this.now()
    if (body.name === undefined) return { known: true, tools: this.handlers.tools(run) }
    try { return { known: true, text: await this.handlers.call(run, body) } }
    catch (error) { return { known: true, error: String(error?.message ?? error).slice(0, 4000) } }
  }

  /** A piece of a file on its way into the project; only for a round that is going on there. */
  async chunk(computer, body) {
    const run = this.mine(computer, body?.run)
    if (!run) return { known: false, error: '这一轮已经结束' }
    this.link(computer.id).seenAt = run.seenAt = this.now()
    return { known: true, sha256: await this.handlers.chunk(run, body) }
  }

  /** A piece of a project file on its way to the computer; only for a round that is going on there. */
  async file(computer, body) {
    const run = this.mine(computer, body?.run)
    if (!run) return { known: false, error: '这一轮已经结束' }
    this.link(computer.id).seenAt = run.seenAt = this.now()
    try { return { known: true, ...await this.handlers.file(run, body) } }
    catch (error) { return { known: true, error: String(error?.message ?? error).slice(0, 1000) } }
  }

  // ------------------------------------------------------------ upkeep and the page

  sweep() {
    const now = this.now()
    for (const run of [...this.runs.values()]) {
      if (now - run.seenAt > this.lostMs && !this.connected(run.computerId)) {
        const name = this.records.get(run.computerId)?.name ?? '那台电脑'
        this.cancel(run, `和「${name}」断开太久，连上后会接着做`, { lost: true })
      }
    }
    for (const [id, link] of this.links) {
      const online = this.connected(id)
      if (link.online !== online) { link.online = online;this.hubStore.touch?.() }
    }
  }

  /** For the page: every computer, what it can do, and what it is doing. */
  view() {
    const here = this.here()?.computer?.id
    return [...this.records.values()].sort((a, b) => a.addedAt - b.addedAt).map(c => {
      const info = this.info(c.id), link = this.links.get(c.id)
      return {
        id: c.id, name: c.name, open: c.open, look: c.look, here: c.id === here, update: info?.update === true, platform: c.platform, kind: COMPUTER_PLATFORMS[c.platform] ?? c.platform, online: this.connected(c.id),
        paused: c.paused || info?.paused === true, pausedThere: info?.paused === true, seenAt: link?.seenAt || null, addedAt: c.addedAt,
        version: info?.version ?? '', system: info?.system ?? '', level: info?.level ?? null, commands: info?.commands === true, screen: info?.screen === true, chats: info?.chats === true,
        executors: info?.executors ?? {}, folders: info?.folders ?? [],
        asking: link?.asking?.op ?? null, answered: link?.answered ?? null, outdated: Boolean(this.program?.version && info?.version && info.version !== this.program.version),
        runs: [...this.runs.values()].filter(r => r.computerId === c.id).map(r => ({ projectId: r.projectId, threadId: r.key.slice(2), startedAt: r.startedAt })),
      }
    })
  }

  stop() {
    clearInterval(this.timer)
    for (const link of this.links.values()) link.waiter?.give([])
    for (const run of [...this.runs.values()]) { run.over = true;this.runs.delete(run.id);run.reject(Object.assign(new Error('总台重启了，会接着做'), { lost: true })) }
  }
}
