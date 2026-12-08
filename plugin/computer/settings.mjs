/**
 * What this computer allows, kept only here: which folders, whether work is limited to them, whether the screen may be
 * used. DSH-projects can ask for a change; only the person at this computer makes it.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const HOME = process.env.DSH_COMPUTER_HOME || (process.platform === 'win32' ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'dsh-computer') : join(homedir(), '.dsh-computer'))
const LOG_MAX = 2 * 1024 * 1024

export class Settings {
  constructor(home = HOME) {
    this.home = home
    this.file = join(home, 'settings.json')
    this.keyFile = join(home, 'key')
    this.joinFile = join(home, 'join.json')
    mkdirSync(home, { recursive: true, mode: 0o700 })
    try { if (process.platform !== 'win32') chmodSync(home, 0o700) } catch { /* not ours to change */ }
    this.load()
  }

  load() {
    let raw = {}
    try { raw = JSON.parse(readFileSync(this.file, 'utf8')) } catch { /* first start */ }
    this.value = {
      base: typeof raw.base === 'string' ? raw.base : '', computerId: typeof raw.computerId === 'string' ? raw.computerId : '', name: typeof raw.name === 'string' ? raw.name : '',
      level: raw.level === 'full' ? 'full' : 'folder', screen: raw.screen === true, chats: raw.chats === true, paused: raw.paused === true,
      workspace: typeof raw.workspace === 'string' && raw.workspace ? raw.workspace : join(homedir(), 'DSH-projects'),
      folders: (Array.isArray(raw.folders) ? raw.folders : []).filter(f => f && /^[a-z0-9_-]{1,40}$/.test(f.id ?? '') && typeof f.path === 'string').map(f => ({ id: f.id, label: String(f.label ?? f.id).slice(0, 80), path: f.path, write: f.write === true && f.whole !== true, ...(f.whole === true ? { whole: true } : {}) })),
      // Project id → its folder's name under the workspace, so a renamed project keeps its files.
      projects: raw.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects) ? { ...raw.projects } : {},
      path: typeof raw.path === 'string' ? raw.path : '',
      // Where an agent's program is, when the owner pinned it.
      executables: raw.executables && typeof raw.executables === 'object' && !Array.isArray(raw.executables) ? { ...raw.executables } : {},
    }
    return this.value
  }

  save(patch = {}) {
    Object.assign(this.value, patch)
    const temp = `${this.file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(this.value, null, 1) + '\n', { mode: 0o600 })
    renameSync(temp, this.file)
  }

  get key() { try { return readFileSync(this.keyFile, 'utf8').trim() } catch { return '' } }
  setKey(key) { writeFileSync(this.keyFile, key + '\n', { mode: 0o600 }) }
  /** Asked to be let in and waiting for the owner's yes on the page. */
  get joining() { try { return JSON.parse(readFileSync(this.joinFile, 'utf8')) } catch { return null } }
  setJoining(join) { if (join) writeFileSync(this.joinFile, JSON.stringify(join) + '\n', { mode: 0o600 }); else rmSync(this.joinFile, { force: true }) }
  get paired() { return Boolean(this.value.base && this.value.computerId && this.key) }

  addFolder(path, { label, write, whole = false }) {
    const known = this.value.folders.find(f => f.path === path)
    if (known) { known.write = write && !whole; this.save(); return known }
    const taken = new Set(this.value.folders.map(f => f.id))
    let id = 'f1'
    for (let n = 1; taken.has(id); n++) id = `f${n}`
    const folder = { id, label: String(label || path).slice(0, 80), path, write: write && !whole, ...(whole ? { whole: true } : {}) }
    this.value.folders.push(folder)
    this.save()
    return folder
  }

  removeFolder(id) { this.save({ folders: this.value.folders.filter(f => f.id !== id) }) }

  /** One line per thing done, for the person at this computer. */
  audit(entry) { this.line('audit.log', JSON.stringify({ at: new Date().toISOString(), ...entry })) }
  log(text) { this.line('log.txt', `${new Date().toISOString()} ${text}`) }
  line(name, text) {
    const file = join(this.home, name)
    try {
      if (existsSync(file) && statSync(file).size > LOG_MAX) { rmSync(file + '.1', { force: true }); renameSync(file, file + '.1') }
      appendFileSync(file, text + '\n', { mode: 0o600 })
    } catch { /* a full disk must not stop the work */ }
  }
}
