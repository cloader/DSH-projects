/** Which file on this computer a request means, and whether it is inside the folder it may touch. */
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

const WINDOWS = process.platform === 'win32'
/** Windows keeps a second, short spelling of many names (SSH~1 for .ssh); only the system's own answer undoes it. */
const real = WINDOWS ? realpathSync.native : realpathSync
/** Names Windows gives a meaning of its own, and characters a file name may not have there. */
const WIN_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i

export class Refused extends Error {}

/** Never handed out, whatever folder was allowed: places and names that hold keys (the same list as the Mac reader's). */
const KEY_PLACES = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.lark-cli', '.dsh-computer', 'keychains'])
const KEY_NAMES = [
  /\.env(\..+)?$/i, /\.(pem|key|p12|pfx|enc|keychain|keychain-db|ppk)$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^(auth|credentials?|secrets?)(\.(json|ya?ml|toml|env|txt|ini|conf))?$/i, /^(device-token|runtime-token|\.netrc|\.npmrc|\.pypirc|\.git-credentials)$/i,
  /(^|[._-])(cookies?|storage-?state)([._-][^/]*)?\.(txt|json)$/i,
  // Named for what they hold, in either language.
  /(^|[._ -])(api[._-]?key|access[._-]?key|secret[._-]?key|token|password|passwd|passphrase)([._ -][^/]*)?\.(txt|json|ya?ml|toml|ini|conf|cfg|csv|md|docx?|xlsx?|pdf)$/i,
  /登[录陆]码|登[录陆]口令|密钥|私钥|密码|口令|令牌|凭证|凭据|授权码|激活码|兑换码|体验码/,
]
/** What went wrong, without the system's own wording: that carries full paths of this computer. */
export function plainError(error, path) {
  const plain = { ENOENT: '没有这个文件或文件夹', ENOTDIR: '路径中间有一段不是文件夹', EISDIR: '这是一个文件夹，不是文件', EACCES: '这台电脑没有权限动它', EPERM: '这台电脑没有权限动它', EBUSY: '它正被别的程序占用', ENOSPC: '那台电脑的磁盘满了', ELOOP: '路径里的链接绕成了圈', ENAMETOOLONG: '路径太长' }[error?.code]
  return plain ? `${plain}${typeof path === 'string' ? `：${path.slice(0, 200)}` : ''}` : String(error?.message ?? error).slice(0, 2000)
}
export const holdsKeys = rel => rel.split('/').some(part => KEY_PLACES.has(part.toLowerCase()) || KEY_NAMES.some(re => re.test(part)))
/** In the whole home folder also off: what programs keep there for themselves, and everything hidden. */
export const homeOff = rel => { const parts = rel.split('/').filter(p => p && p !== '.'); return ['library', 'appdata'].includes((parts[0] ?? '').toLowerCase()) || parts.some(p => p.startsWith('.')) }
/** Text of the whole home folder goes out with whatever looks like a key taken out. */
const MASKS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[已打码]'], [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[已打码]'],
  [/\b((?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs]|dshc|hf|npm|xai|gsk|pplx|figd|sntrys|shpat|cfat|cfut)[-_])[A-Za-z0-9_-]{16,}/g, '$1[已打码]'],
  [/\b(AIza)[0-9A-Za-z_-]{30,}/g, '$1[已打码]'], [/\b(ya29\.)[0-9A-Za-z_-]{20,}/g, '$1[已打码]'], [/((?:__enter|[?&](?:c|code|key|sig|signature|token|access_token|auth|ticket|pwd|password))(?:\?c)?=)[^\s"'\\<>&]{8,}/gi, '$1[已打码]'],
  [/(\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s"'\\/:@]{1,80}:)[^\s"'\\/@]{3,}@/gi, '$1[已打码]@'], [/((?:set-)?cookie["'\\]*\s*:\s*["'\\]*)[^\r\n"'\\]{12,}/gi, '$1[已打码]'], [/\bAKIA[0-9A-Z]{16}\b/g, '[已打码]'], [/\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[已打码]'],
  [/((?:(?:api|access|private|secret|auth|app|client|signing|encryption)[_-]?(?:key|secret|token)|secret|token|passw(?:or)?d|authorization|credentials?)["'\\]*\s*[:=]\s*["'\\]*)([^\s"'\\,;&]{8,})/gi, '$1[已打码]'],
]
export const masked = text => MASKS.reduce((out, [pattern, instead]) => out.replace(pattern, instead), text)

/** A folder name made from a project's name, safe on both systems. */
export function folderNameOf(name, id) {
  const clean = String(name ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/[. ]+$/, '').trim().slice(0, 60)
  return clean === '' || clean === '.' || clean === '..' || WIN_RESERVED.test(clean) ? String(id) : clean
}

export function inside(base, target, { windows = WINDOWS } = {}) {
  const a = windows ? base.toLowerCase() : base, b = windows ? target.toLowerCase() : target
  if (a === b) return true
  const rel = relative(a, b)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

/** The real path of what exists, with the rest of the path put back: a link on the way cannot lead out unnoticed. */
function realish(path) {
  let head = path, tail = []
  while (!existsSync(head)) {
    // A link whose target is missing would be followed on writing.
    try { if (lstatSync(head).isSymbolicLink()) throw new Refused('路径里有失效的链接') } catch (error) { if (error instanceof Refused) throw error }
    const up = dirname(head)
    if (up === head) break
    tail.unshift(basename(head)); head = up
  }
  return join(real(head), ...tail)
}

/** A path given relative to the folder, as a real path inside it; anything else is refused. */
export function within(base, given, { windows = WINDOWS } = {}) {
  const path = String(given ?? '.').trim() || '.'
  if (path.length > 1000 || /[\u0000-\u001f]/.test(path)) throw new Refused('路径无效')
  if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.startsWith('\\\\') || path.startsWith('~')) throw new Refused('路径要相对项目文件夹写')
  if (windows) for (const part of path.split(/[\\/]+/)) if (part !== '.' && part !== '..' && part !== '' && (WIN_RESERVED.test(part) || /[:*?"<>|]/.test(part) || /[. ]$/.test(part))) throw new Refused('路径里有 Windows 不允许的名字')
  const root = real(base), full = realish(resolve(root, path))
  if (!inside(root, full, { windows })) throw new Refused('这个路径在允许的文件夹外面')
  return { root, full, rel: relative(root, full).split(sep).join('/') || '.' }
}

/** The folder a task works in here: one the owner allowed, else the project's own under the workspace (made when needed). */
export function baseFor(settings, { folder, project } = {}) {
  const value = settings.value
  if (folder) {
    const found = value.folders.find(f => f.id === folder)
    if (!found) throw new Refused('这台电脑上已经没有放行这个文件夹')
    if (!existsSync(found.path)) throw new Refused(`放行的文件夹「${found.label}」不见了`)
    return { path: real(found.path), write: found.write && !found.whole, label: found.label, ...(found.whole ? { whole: true } : {}) }
  }
  const id = String(project?.id ?? '')
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Refused('没有说明是哪个项目')
  let name = value.projects[id]
  if (typeof name !== 'string' || !name) {
    name = folderNameOf(project?.name, id)
    const taken = new Set(Object.entries(value.projects).filter(([k]) => k !== id).map(([, v]) => String(v).toLowerCase()))
    if (taken.has(name.toLowerCase())) name = `${name} ${id}`
    settings.save({ projects: { ...value.projects, [id]: name } })
  }
  const path = join(value.workspace, name)
  if (!inside(resolve(value.workspace), resolve(path))) throw new Refused('项目文件夹无效')
  mkdirSync(path, { recursive: true })
  return { path: real(path), write: true, label: name }
}

/** A whole drive, or a folder that holds the home folder, is never allowed; the home folder itself only to look at. */
export function tooWide(path, home) {
  const full = real(path), own = real(home)
  return parse(full).root === full || (full !== own && inside(full, own))
}
export const isHome = (path, home) => real(path) === real(home)
/** A folder on this computer, as it really is (~ and links resolved); null when it is not one. */
export function realOf(given) {
  const path = String(given ?? '').trim()
  if (!path || path.length > 1000 || /[\u0000-\u001f]/.test(path)) return null
  const full = real(path.startsWith('~') ? join(homedir(), path.slice(1)) : path)
  try { return statSync(full).isDirectory() ? full : null } catch { return null }
}
