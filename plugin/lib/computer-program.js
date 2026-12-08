/**
 * The program a computer runs (plugin/computer) and the one-line install commands, served to anyone who asks: neither
 * holds a secret. What lets a computer in is the one-time code, typed into the command by the owner's own page.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

/** Every file of the program, in the order the installer takes them. */
export const PROGRAM_FILES = ['main.mjs', 'link.mjs', 'net.mjs', 'settings.mjs', 'system.mjs', 'paths.mjs', 'limits.mjs', 'runners.mjs', 'tools.mjs', 'hands.mjs', 'look.mjs', 'chats.mjs']
const ROOT = fileURLToPath(new URL('../computer/', import.meta.url))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
/** The Node it brings along when the computer has none that is new enough. */
export const NODE_VERSION = 'v24.15.0'

export class ComputerProgram {
  /** @param {{ url?: string, root?: string }} options - `url`: the address computers reach this entrance at. */
  constructor({ url, root = ROOT } = {}) {
    this.url = typeof url === 'string' && /^https?:\/\/[^\s'"`$]+$/.test(url) ? url.replace(/\/+$/, '') : null
    this.files = new Map(PROGRAM_FILES.map(name => [name, readFileSync(join(root, name))]))
    this.version = sha(Buffer.concat([...this.files.values()])).slice(0, 12)
    this.scripts = { 'install.sh': readFileSync(join(root, 'install.sh'), 'utf8'), 'install.ps1': readFileSync(join(root, 'install.ps1'), 'utf8') }
  }

  /** The address to put in a command: the configured one, else (trying it on this very machine) the one asked at. */
  base(host) {
    if (this.url) return this.url
    return /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(host ?? '') ? `http://${host}` : null
  }

  serve(path, host) {
    if (path === '/computer/program.json') return { type: 'application/json; charset=utf-8', body: JSON.stringify({ version: this.version, files: [...this.files].map(([name, bytes]) => ({ name, sha256: sha(bytes) })) }) }
    const script = /^\/computer\/(install\.(?:sh|ps1))$/.exec(path)
    if (script) {
      const base = this.base(host)
      return base ? { type: 'text/plain; charset=utf-8', body: this.scripts[script[1]].replaceAll('__BASE__', base).replaceAll('__NODE__', NODE_VERSION) } : null
    }
    const file = /^\/computer\/program\/([a-z]+\.mjs)$/.exec(path)
    return file && this.files.has(file[1]) ? { type: 'text/plain; charset=utf-8', body: this.files.get(file[1]) } : null
  }

  /** The two commands without any code: the owner says yes on the page instead. They can be written down anywhere. */
  fixed(host) {
    const base = this.base(host)
    return base ? { mac: `curl -fsSL ${base}/computer/install.sh | sh`, windows: `irm ${base}/computer/install.ps1 | iex` } : null
  }

  /** The two commands, with a fresh code in them. */
  commands(code, host) {
    const base = this.base(host)
    if (!base) return null
    return {
      mac: `curl -fsSL ${base}/computer/install.sh | DSH_CODE=${code} sh`,
      windows: `$env:DSH_CODE='${code}'; irm ${base}/computer/install.ps1 | iex`,
    }
  }
}
