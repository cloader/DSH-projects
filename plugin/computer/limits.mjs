/**
 * What a command held to a folder may look at on a Mac: the system, the tools, that folder, and the folders the owner
 * allowed. The rest of the home folder is off, and with it every place programs keep sign-ins.
 */
import { readdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { inside } from './paths.mjs'

/** Hidden in the home folder, but the tools themselves: a command cannot do without them. */
const TOOLS = ['.local', '.npm', '.nvm', '.volta', '.fnm', '.bun', '.deno', '.cargo', '.rustup', '.pyenv', '.rbenv', '.asdf', '.sdkman', '.m2', '.gradle', '.cache', '.gitconfig', '.gitignore_global', '.CFUserTextEncoding', '.node-gyp', '.electron-gyp', '.matplotlib', '.fonts', '.config/git',
  'Library/Python', 'Library/Developer', 'Library/Frameworks', 'Library/Fonts', 'Library/Java', 'Library/pnpm',
  ...['ms-playwright', 'go-build', 'pip', 'electron', 'node-gyp', 'Homebrew', 'pnpm', 'Yarn', 'deno', 'Cypress'].map(name => `Library/Caches/${name}`)]
/** Parts of those that hold keys or records all the same. */
const TOOLS_OFF = ['.local/state', '.local/share/keyrings', '.cargo/credentials', '.cargo/credentials.toml', '.m2/settings.xml', '.m2/settings-security.xml', '.gradle/gradle.properties', '.cache/huggingface']
const names = dir => { try { return readdirSync(dir) } catch { return [] } }
const real = path => { try { return realpathSync(path) } catch { return path } }

/** Folders of the home folder that may be read besides the tools: the working folder's own, and the allowed ones. */
function readable(settings, base, home) {
  const list = [base]
  for (const f of settings.value.folders) {
    if (!f.whole) list.push(real(f.path))
    else for (const name of names(home)) if (!name.startsWith('.') && !['library', 'appdata'].includes(name.toLowerCase())) list.push(join(home, name))
  }
  return list
}

/**
 * For agents with a list of their own of what is not to be read (Codex, Claude Code): what in the home folder is off, and
 * the tools inside that may be read all the same. A folder on the way to something allowed is gone through, not named:
 * naming it would shut what is inside too. Kept short: an agent checks the whole list for every command.
 */
export function offLimits(settings, base, home) {
  const keep = readable(settings, base, home), tools = TOOLS.map(name => join(home, name)), off = []
  const walk = dir => {
    for (const name of names(dir)) {
      const path = join(dir, name)
      if (tools.includes(path) || keep.some(k => inside(k, path))) continue
      if (keep.some(k => inside(path, k))) walk(path)
      else off.push(path)
    }
  }
  walk(home)
  return { off: [...off, ...TOOLS_OFF.map(name => join(home, name)).filter(path => !keep.some(k => inside(k, path)))], tools: tools.filter(path => off.some(o => inside(o, path))) }
}

const literal = path => '"' + path.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
const subpaths = list => list.map(path => `(subpath ${literal(path)})`).join(' ')

/** The system's own sandbox for one command: closed unless said, no network, writing only in the folder and for temporary files. */
export function sandboxProfile(settings, base, { home, temp }) {
  // The temporary folder and its neighbour, where compilers keep what they work with.
  const scratch = [dirname(real(temp)), '/private/tmp', '/private/var/tmp'], write = [base, ...scratch]
  const keyNames = `^${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(.*/)?(\\.env(\\.[^/]*)?|[^/]*\\.(pem|key|p12|pfx|ppk)|id_(rsa|dsa|ecdsa|ed25519)[^/]*|\\.netrc|\\.npmrc|\\.pypirc|\\.git-credentials|(auth|credentials?|secrets?)\\.(json|ya?ml|toml|txt|ini)|[^/]*(登录码|登陆码|密钥|私钥|密码|口令|令牌|凭证|凭据|授权码|激活码|兑换码|体验码)[^/]*)$`
  return `(version 1)
(deny default)
(allow process-exec)
(allow process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow sysctl-read)
(allow ipc-posix-sem)
(allow pseudo-tty)
(allow iokit-open (iokit-registry-entry-class "RootDomainUserClient"))
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership") (global-name "com.apple.bsd.dirhelper") (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") (global-name "com.apple.PowerManagement.control"))
(allow file-read*)
(deny file-read-data (subpath ${literal(home)}))
(allow file-read-data ${subpaths(readable(settings, base, home))}${settings.value.folders.some(f => f.whole) ? ` (literal ${literal(home)})` : ''})
(deny file-read-data (regex #"${keyNames.replace(/"/g, '\\"')}"))
(allow file-read-data ${subpaths(TOOLS.map(name => join(home, name)))})
(deny file-read-data ${subpaths(TOOLS_OFF.map(name => join(home, name)))})
(allow file-read-data (subpath ${literal(base)}))
(allow file-write* ${subpaths(write)})
(allow file-write-data file-ioctl (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper"))
(allow file-read* file-write* file-ioctl (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$"))
(deny file-link (subpath ${literal(home)}))
(allow file-link ${subpaths([base])})`
}
