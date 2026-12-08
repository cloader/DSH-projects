/** What differs between Mac, Windows and Linux: finding programs, starting and stopping them, dialogs, start at sign-in, the screen. */
import { execFile, spawn } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, hostname, release, tmpdir, version as osVersion } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const WINDOWS = process.platform === 'win32', MAC = process.platform === 'darwin'
const APP = dirname(fileURLToPath(import.meta.url))
const AUTOSTART = 'com.dsh-projects.computer'

/** Run a program and take its output; never throws. */
export function output(file, args, { timeoutMs = 15_000, input, env, max = 1024 * 1024 } = {}) {
  return new Promise(done => {
    const child = execFile(file, args, { timeout: timeoutMs, maxBuffer: max, windowsHide: true, encoding: 'utf8', ...(env ? { env } : {}) }, (error, stdout, stderr) =>
      done({ ok: !error, code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, out: stdout ?? '', err: stderr ?? '' }))
    child.on('error', () => {})
    if (input !== undefined) { child.stdin?.on('error', () => {}); child.stdin?.end(input) }
  })
}

/** A PowerShell script, handed over whole so no quoting can break it; its output comes back as UTF-8. */
export function powershell(script, options = {}) {
  const whole = `$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n$OutputEncoding=[Console]::OutputEncoding\n${script}`
  const root = process.env.SystemRoot || 'C:\\Windows'
  return output(join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...(options.sta ? ['-STA'] : []), '-EncodedCommand', Buffer.from(whole, 'utf16le').toString('base64')], options)
}

// ---------------------------------------------------------------- finding and starting programs

/** Where programs usually are: a program started at sign-in gets a much shorter PATH than a terminal does. */
function usualPlaces() {
  const home = homedir(), env = process.env
  if (WINDOWS) return [env.APPDATA && join(env.APPDATA, 'npm'), join(home, '.local', 'bin'), join(home, '.bun', 'bin'), env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'), env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'nodejs'),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'), env.ProgramFiles && join(env.ProgramFiles, 'nodejs'), env.ProgramFiles && join(env.ProgramFiles, 'Git', 'cmd')].filter(Boolean)
  return [join(home, '.local', 'bin'), join(home, '.local', 'node', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.npm-global', 'bin'), join(home, '.bun', 'bin'), join(home, '.volta', 'bin'), join(home, '.claude', 'local'), '/usr/bin', '/bin', '/usr/sbin', '/sbin']
}

/** This computer's search path: the one the owner's terminal had when this was installed, the current one, the usual places. */
export function searchPath(saved = '') {
  const seen = new Set(), out = []
  for (const dir of [...saved.split(delimiter), ...(process.env.PATH ?? process.env.Path ?? '').split(delimiter), ...usualPlaces()]) {
    if (!dir || !isAbsolute(dir)) continue
    const key = WINDOWS ? dir.toLowerCase() : dir
    if (!seen.has(key)) { seen.add(key); out.push(dir) }
  }
  return out.join(delimiter)
}

/** The program a name means here, or null. On Windows a bare name is tried with the endings that can be started. */
export function which(name, path) {
  if (isAbsolute(name)) return existsSync(name) ? name : null
  const endings = WINDOWS ? ['.exe', '.cmd', '.bat', '.com'] : ['']
  for (const dir of path.split(delimiter)) for (const ending of endings) {
    const file = join(dir, name + ending)
    try { if (!statSync(file).isFile()) continue; if (!WINDOWS) accessSync(file, constants.X_OK); return file } catch { /* not here */ }
  }
  return null
}

/**
 * How to start a program. npm puts a small .cmd in front of a JavaScript file on Windows; a .cmd takes its words apart
 * again, so the JavaScript file is started directly. A .cmd that is not one of those is refused: nothing handed to it
 * could be quoted safely.
 */
export function launch(file, args) {
  if (!WINDOWS || !/\.(cmd|bat)$/i.test(file)) return { file, args }
  let text = ''
  try { text = readFileSync(file, 'utf8').slice(0, 20_000) } catch { /* unreadable */ }
  const script = /"%(?:~dp0|dp0%)\\([^"]+?\.(?:c|m)?js)"/i.exec(text) ?? /"%~dp0\\?([^"]+?\.(?:c|m)?js)"/i.exec(text)
  if (script) return { file: process.execPath, args: [resolve(dirname(file), script[1]), ...args] }
  const program = /"%(?:~dp0|dp0%)\\([^"]+?\.exe)"/i.exec(text)
  if (program) return { file: resolve(dirname(file), program[1]), args }
  throw new Error(`没法安全地启动 ${file}`)
}

/** Every program now running here: its number, who started it, and when (a number is used again later, a start is not). */
async function programs() {
  const { out } = await output('/bin/ps', ['-axo', 'pid=,ppid=,lstart='], { max: 16 * 1024 * 1024 })
  return out.split('\n').map(line => /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line)).filter(Boolean).map(m => ({ pid: Number(m[1]), parent: Number(m[2]), began: m[3] }))
}

/**
 * Stop a program and everything it started, however deep: an agent puts the commands it runs in groups of their own, so
 * stopping its own group leaves them running. Done when all of it is gone.
 */
async function stopAll(pid) {
  if (WINDOWS) { await output(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F']); return }
  const all = await programs(), mine = all.filter(p => p.pid === pid)
  for (const one of mine) for (const p of all) if (p.parent === one.pid && p.pid !== process.pid && !mine.includes(p)) mine.push(p)
  const tell = (list, signal) => { for (const p of list) { try { process.kill(p.pid, signal) } catch { /* gone */ } } }
  tell(mine, 'SIGTERM')
  for (let i = 0; i < 10; i++) {
    await new Promise(done => setTimeout(done, i < 4 ? 100 : 600))
    const now = new Map((await programs()).map(p => [p.pid, p.began])), left = mine.filter(p => now.get(p.pid) === p.began)
    if (!left.length) return
    if (i >= 8) tell(left, 'SIGKILL')
  }
}

const stopping = new WeakMap()
/** Stop a program this one started. Asked twice it is stopped once; resolves when all of it is gone. */
export function killTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return stopping.get(child) ?? Promise.resolve()
  if (!stopping.has(child)) stopping.set(child, stopAll(child.pid).catch(() => {}))
  return stopping.get(child)
}

/** How a running program was started, or '' when there is no such program. */
export async function commandLine(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) return ''
  if (WINDOWS) return (await powershell(`$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if($p){[Console]::Out.Write($p.CommandLine)}`)).out
  return (await output('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)])).out
}

/** Stop a program by its number, with everything it started. */
export const killPid = pid => stopAll(pid)

/** Names a started agent must not inherit: they would tie it to the session this was itself started from. */
const NEVER = /^(CLAUDECODE|CLAUDE_CODE_(ENTRYPOINT|EXECPATH|SESSION_ID|SSE_PORT)|DSH_)/
export function childEnv(path) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) if (!NEVER.test(key) && !/^path$/i.test(key)) env[key] = value
  return { ...env, PATH: path }
}

export function start(file, args, options = {}) {
  return spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !WINDOWS, ...options })
}

// ---------------------------------------------------------------- what this computer is

export async function describe() {
  if (MAC) { const v = await output('/usr/bin/sw_vers', ['-productVersion']); return `macOS ${v.out.trim() || release()}` }
  if (WINDOWS) return `${osVersion() || 'Windows'} ${release()}`
  return `Linux ${release()}`
}

export async function computerName() {
  if (MAC) { const v = await output('/usr/sbin/scutil', ['--get', 'ComputerName']); if (v.out.trim()) return v.out.trim() }
  if (WINDOWS && process.env.COMPUTERNAME) return process.env.COMPUTERNAME
  return hostname().replace(/\.local$/, '')
}

/** The system's own proxy setting, as "host:port" entries. */
export async function systemProxies() {
  if (MAC) {
    const { out } = await output('/usr/sbin/scutil', ['--proxy'], { timeoutMs: 5000 })
    const value = name => new RegExp(`\\b${name} : (\\S+)`).exec(out)?.[1]
    return ['HTTPS', 'HTTP'].filter(k => value(`${k}Enable`) === '1' && value(`${k}Proxy`) && value(`${k}Port`)).map(k => `${value(`${k}Proxy`)}:${value(`${k}Port`)}`)
  }
  if (WINDOWS) {
    const { out } = await output(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe'), ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { timeoutMs: 5000 })
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out)) return []
    const server = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(out)?.[1] ?? ''
    const parts = server.split(';').map(p => p.trim()).filter(Boolean)
    return parts.map(p => /^(?:(https?)=)?([^=]+)$/i.exec(p)).filter(Boolean).sort((a, b) => (b[1] === 'https') - (a[1] === 'https')).map(m => m[2].replace(/^https?:\/\//i, ''))
  }
  return []
}

// ---------------------------------------------------------------- asking the person at this computer

const apple = value => '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '" & return & "') + '"'
/** PowerShell takes the curly quotes for straight ones: each is doubled, so that no text gets out of its quotes. */
export const ps = value => "'" + String(value).replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&') + "'"

/** A folder chosen in the system's own window, or null. */
export async function pickFolder(prompt) {
  if (MAC) { const r = await output('/usr/bin/osascript', ['-e', 'activate', '-e', `POSIX path of (choose folder with prompt ${apple(prompt)})`], { timeoutMs: 170_000 }); return r.ok && r.out.trim() ? r.out.trim().replace(/\/+$/, '') || '/' : null }
  if (WINDOWS) {
    const r = await powershell(`Add-Type -AssemblyName System.Windows.Forms\n$owner=New-Object System.Windows.Forms.Form -Property @{TopMost=$true;ShowInTaskbar=$false;Opacity=0;StartPosition='CenterScreen'}\n$owner.Show();$owner.Activate()\n$d=New-Object System.Windows.Forms.FolderBrowserDialog\n$d.Description=${ps(prompt)}\nif($d.ShowDialog($owner) -eq 'OK'){[Console]::Out.Write($d.SelectedPath)}\n$owner.Close()`, { timeoutMs: 170_000, sta: true })
    return r.ok && r.out.trim() ? r.out.trim() : null
  }
  return null
}

/** A question with buttons; the index of the one pressed, or -1. The last button is the safe one. */
export async function choose(text, buttons) {
  if (MAC) {
    const r = await output('/usr/bin/osascript', ['-e', 'activate', '-e', `display dialog ${apple(text)} with title "DSH-projects" buttons {${[...buttons].reverse().map(apple).join(', ')}} default button ${apple(buttons.at(-1))} with icon caution giving up after 150`], { timeoutMs: 170_000 })
    const pressed = /button returned:([^,\n]*)/.exec(r.out)?.[1]?.trim()
    return pressed ? buttons.indexOf(pressed) : -1
  }
  if (WINDOWS) {
    const made = buttons.map((b, i) => `$b=New-Object System.Windows.Forms.Button;$b.Text=${ps(b)};$b.AutoSize=$true;$b.Padding='8,4,8,4';$b.Tag=${i};$b.Add_Click({$form.Tag=$this.Tag;$form.Close()});[void]$row.Controls.Add($b)`).join('\n')
    const r = await powershell(`Add-Type -AssemblyName System.Windows.Forms\nAdd-Type -AssemblyName System.Drawing\n[System.Windows.Forms.Application]::EnableVisualStyles()\n$form=New-Object System.Windows.Forms.Form -Property @{Text='DSH-projects';TopMost=$true;StartPosition='CenterScreen';AutoSize=$true;AutoSizeMode='GrowAndShrink';FormBorderStyle='FixedDialog';MaximizeBox=$false;MinimizeBox=$false;Padding='16,16,16,16';Tag=-1}\n$col=New-Object System.Windows.Forms.FlowLayoutPanel -Property @{FlowDirection='TopDown';AutoSize=$true;WrapContents=$false}\n$label=New-Object System.Windows.Forms.Label -Property @{Text=${ps(text)};AutoSize=$true;MaximumSize=(New-Object System.Drawing.Size(460,0))}\n$row=New-Object System.Windows.Forms.FlowLayoutPanel -Property @{AutoSize=$true;Margin='0,16,0,0'}\n${made}\n[void]$col.Controls.Add($label);[void]$col.Controls.Add($row);[void]$form.Controls.Add($col)\n$form.AcceptButton=$row.Controls[$row.Controls.Count-1]\n[void]$form.ShowDialog()\n[Console]::Out.Write($form.Tag)`, { timeoutMs: 170_000, sta: true })
    const index = Number(r.out.trim())
    return r.ok && Number.isInteger(index) && index >= 0 && index < buttons.length ? index : -1
  }
  return -1
}

// ---------------------------------------------------------------- start at sign-in

const xml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** The variables that change which files and program this uses; a second installation on one computer keeps its own. */
function label(home) { return /\.dsh-computer$|[\\/]dsh-computer$/.test(home) ? AUTOSTART : `${AUTOSTART}.${home.split(/[\\/]/).filter(Boolean).at(-1).replace(/[^A-Za-z0-9-]/g, '')}` }
const plistPath = home => join(homedir(), 'Library', 'LaunchAgents', label(home) + '.plist')
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'

/** Start the program now and at every sign-in. */
export async function enable(home) {
  const main = join(APP, 'main.mjs')
  if (MAC) {
    const file = plistPath(home), domain = `gui/${process.getuid()}`
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${xml(label(home))}</string>\n<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(main)}</string><string>run</string></array>\n<key>EnvironmentVariables</key><dict><key>DSH_COMPUTER_HOME</key><string>${xml(home)}</string></dict>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n<key>ThrottleInterval</key><integer>15</integer>\n<key>ProcessType</key><string>Interactive</string>\n<key>StandardErrorPath</key><string>${xml(join(home, 'error.txt'))}</string>\n</dict></plist>\n`)
    await output('/bin/launchctl', ['bootout', domain, file])
    for (let i = 0; i < 10; i++) {
      const r = await output('/bin/launchctl', ['bootstrap', domain, file])
      if (r.ok) return true
      await new Promise(done => setTimeout(done, 500))
    }
    return false
  }
  if (WINDOWS) {
    // A console program started at sign-in would open a window; the small script starts it with none.
    const script = join(home, 'start.ps1')
    writeFileSync(script, `\ufeff$env:DSH_COMPUTER_HOME=${ps(home)}\nStart-Process -FilePath ${ps(process.execPath)} -ArgumentList @(${ps(`"${main}"`)},'watch') -WindowStyle Hidden\n`)
    const root = process.env.SystemRoot || 'C:\\Windows'
    const command = `"${join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')}" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${script}"`
    const r = await output(join(root, 'System32', 'reg.exe'), ['add', RUN_KEY, '/v', label(home), '/t', 'REG_SZ', '/d', command, '/f'])
    if (!r.ok) return false
    const go = await powershell(`$env:DSH_COMPUTER_HOME=${ps(home)}\nStart-Process -FilePath ${ps(process.execPath)} -ArgumentList @(${ps(`"${main}"`)},'watch') -WindowStyle Hidden`)
    return go.ok
  }
  const file = join(homedir(), '.config', 'systemd', 'user', label(home) + '.service')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `[Unit]\nDescription=DSH-projects: this computer\nAfter=network-online.target\n[Service]\nEnvironment=DSH_COMPUTER_HOME=${home}\nExecStart=${process.execPath} ${main} run\nRestart=always\nRestartSec=15\n[Install]\nWantedBy=default.target\n`)
  await output('systemctl', ['--user', 'daemon-reload'])
  return (await output('systemctl', ['--user', 'enable', '--now', label(home) + '.service'])).ok
}

export async function disable(home) {
  if (MAC) { await output('/bin/launchctl', ['bootout', `gui/${process.getuid()}`, plistPath(home)]); rmSync(plistPath(home), { force: true }); return }
  if (WINDOWS) { await output(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe'), ['delete', RUN_KEY, '/v', label(home), '/f']); return }
  await output('systemctl', ['--user', 'disable', '--now', label(home) + '.service'])
}

// ---------------------------------------------------------------- a newer program

/** The newest program files in place of those in `app`: all fetched and checked first, what they replace kept beside. */
export async function renewProgram({ get, app, home }) {
  const sum = bytes => createHash('sha256').update(bytes).digest('hex'), fresh = []
  for (const { name, sha256 } of JSON.parse((await get('/computer/program.json')).toString('utf8')).files) {
    if (!/^[a-z]+\.mjs$/.test(name)) throw new Error('文件名不对')
    const bytes = await get(`/computer/program/${name}`)
    if (sum(bytes) !== sha256) throw new Error(`${name} 校验不对`)
    fresh.push([name, bytes])
  }
  const old = join(home, 'old-' + new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-'))
  for (const [name, bytes] of fresh) {
    const file = join(app, name), before = existsSync(file) ? readFileSync(file) : null
    if (before && !before.equals(bytes)) { mkdirSync(old, { recursive: true }); writeFileSync(join(old, name), before) }
    writeFileSync(file + '.new', bytes); renameSync(file + '.new', file)
  }
}

// ---------------------------------------------------------------- the screen

const JXA_POINT = `ObjC.import('CoreGraphics');ObjC.import('AppKit');`
/** A picture of the main screen, at most 1600 wide, with the size its coordinates are in and the scale back to the real ones. */
export async function look() {
  const file = join(tmpdir(), `dshc-${randomBytes(6).toString('hex')}.jpg`)
  try {
    if (MAC) {
      const size = await output('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `${JXA_POINT}var f=$.NSScreen.screens.objectAtIndex(0).frame;f.size.width+'x'+f.size.height`])
      const m = /(\d+)(?:\.\d+)?x(\d+)/.exec(size.out)
      const shot = await output('/usr/sbin/screencapture', ['-x', '-m', '-t', 'jpg', file], { timeoutMs: 20_000 })
      if (!shot.ok || !existsSync(file) || !m) throw new Error('截不到屏幕。在「系统设置 → 隐私与安全性 → 录屏」里允许 node，再试一次')
      const real = { width: Number(m[1]), height: Number(m[2]) }, width = Math.min(1600, real.width)
      await output('/usr/bin/sips', ['--resampleWidth', String(width), file])
      return { data: readFileSync(file).toString('base64'), type: 'image/jpeg', width, height: Math.round(real.height * width / real.width), scale: real.width / width }
    }
    if (WINDOWS) {
      const r = await powershell(`Add-Type -AssemblyName System.Drawing\nAdd-Type -AssemblyName System.Windows.Forms\nAdd-Type -Namespace D -Name P -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'\n[void][D.P]::SetProcessDPIAware()\n$s=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds\n$b=New-Object System.Drawing.Bitmap $s.Width,$s.Height\n$g=[System.Drawing.Graphics]::FromImage($b)\n$g.CopyFromScreen($s.Location,[System.Drawing.Point]::Empty,$s.Size)\n$w=[Math]::Min(1600,$s.Width);$h=[int][Math]::Round($s.Height*$w/$s.Width)\n$o=New-Object System.Drawing.Bitmap $b,$w,$h\n$o.Save(${ps(file)},[System.Drawing.Imaging.ImageFormat]::Jpeg)\n[Console]::Out.Write("$w x $h x $($s.Width)")`, { timeoutMs: 30_000 })
      const m = /(\d+) x (\d+) x (\d+)/.exec(r.out)
      if (!r.ok || !m || !existsSync(file)) throw new Error('截不到屏幕：可能锁屏了，或者没有人登录着')
      return { data: readFileSync(file).toString('base64'), type: 'image/jpeg', width: Number(m[1]), height: Number(m[2]), scale: Number(m[3]) / Number(m[1]) }
    }
    throw new Error('这台电脑还不支持看屏幕')
  } finally { rmSync(file, { force: true }) }
}

const MAC_KEYS = { enter: 36, return: 36, tab: 48, space: 49, delete: 51, backspace: 51, esc: 53, escape: 53, left: 123, right: 124, down: 125, up: 126, home: 115, end: 119, pageup: 116, pagedown: 121, forwarddelete: 117 }
const MAC_MODS = { cmd: 'command down', command: 'command down', ctrl: 'control down', control: 'control down', alt: 'option down', option: 'option down', shift: 'shift down' }
const WIN_KEYS = { enter: 0x0d, return: 0x0d, tab: 0x09, space: 0x20, delete: 0x2e, backspace: 0x08, esc: 0x1b, escape: 0x1b, left: 0x25, up: 0x26, right: 0x27, down: 0x28, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, win: 0x5b }
const WIN_MODS = { ctrl: 0x11, control: 0x11, cmd: 0x11, command: 0x11, alt: 0x12, option: 0x12, shift: 0x10, win: 0x5b }

/** A key press written as "ctrl+s": its modifiers and its key. */
export function keyCombo(text) {
  const parts = String(text ?? '').toLowerCase().split('+').map(p => p.trim()).filter(Boolean)
  const key = parts.pop()
  return key ? { key, mods: parts } : null
}

/** One action with mouse or keyboard, in real screen coordinates. */
export async function act({ op, x, y, toX, toY, text, amount }) {
  const need = (...values) => { for (const v of values) if (!Number.isFinite(v) || v < 0 || v > 20_000) throw new Error('要给出屏幕上的坐标') }
  const done = r => { if (!r.ok) throw new Error(MAC && /not allowed|assistive|1002|-25211/i.test(r.err) ? '没有权限操作鼠标键盘。在「系统设置 → 隐私与安全性 → 辅助功能」里允许 node，再试一次' : '这一步没做成') }
  if (['click', 'double', 'right', 'move', 'drag'].includes(op)) need(x, y)
  if (op === 'drag') need(toX, toY)
  if (MAC) {
    if (op === 'type') {
      if (typeof text !== 'string' || !text) throw new Error('没有要输入的文字')
      // Through the clipboard, so any writing system arrives whole; what was on it is put back.
      const before = await output('/usr/bin/pbpaste', [], { max: 4 * 1024 * 1024 })
      await output('/usr/bin/pbcopy', [], { input: text })
      const r = await output('/usr/bin/osascript', ['-e', 'tell application "System Events" to keystroke "v" using command down'])
      await new Promise(go => setTimeout(go, 300))
      if (before.ok) await output('/usr/bin/pbcopy', [], { input: before.out })
      return done(r)
    }
    if (op === 'key') {
      const combo = keyCombo(text)
      if (!combo) throw new Error('没有按键名')
      const mods = combo.mods.map(m => MAC_MODS[m]).filter(Boolean), using = mods.length ? ` using {${mods.join(', ')}}` : ''
      const press = Object.hasOwn(MAC_KEYS, combo.key) ? `key code ${MAC_KEYS[combo.key]}` : combo.key.length === 1 ? `keystroke ${apple(combo.key)}` : null
      if (!press) throw new Error(`不认识这个按键：${combo.key}`)
      return done(await output('/usr/bin/osascript', ['-e', `tell application "System Events" to ${press}${using}`]))
    }
    const move = (type, px, py, button = 0) => `$.CGEventPost($.kCGHIDEventTap,$.CGEventCreateMouseEvent($(),${type},{x:${px},y:${py}},${button}));`
    const script = {
      move: () => move(5, x, y), click: () => move(5, x, y) + move(1, x, y) + move(2, x, y), right: () => move(5, x, y) + move(3, x, y, 1) + move(4, x, y, 1),
      double: () => move(5, x, y) + `for(var n=1;n<=2;n++){[1,2].forEach(function(t){var e=$.CGEventCreateMouseEvent($(),t,{x:${x},y:${y}},0);$.CGEventSetIntegerValueField(e,$.kCGMouseEventClickState,n);$.CGEventPost($.kCGHIDEventTap,e)})}`,
      drag: () => move(5, x, y) + move(1, x, y) + 'delay(0.1);' + move(6, toX, toY) + 'delay(0.1);' + move(2, toX, toY),
      scroll: () => (Number.isFinite(x) && Number.isFinite(y) ? move(5, x, y) : '') + `$.CGEventPost($.kCGHIDEventTap,$.CGEventCreateScrollWheelEvent($(),$.kCGScrollEventUnitLine,1,${-Math.trunc(Number(amount) || 5)}));`,
    }[op]
    if (!script) throw new Error('不支持这个操作')
    return done(await output('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `${JXA_POINT}${script()}''`]))
  }
  if (WINDOWS) {
    const api = `Add-Type -Namespace D -Name U -MemberDefinition @'\n[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();\n[DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);\n[DllImport("user32.dll")] public static extern void mouse_event(uint f,uint x,uint y,int d,UIntPtr e);\n[DllImport("user32.dll")] public static extern void keybd_event(byte k,byte s,uint f,UIntPtr e);\n'@\n[void][D.U]::SetProcessDPIAware()\nfunction M($f,$d=0){[D.U]::mouse_event($f,0,0,$d,[UIntPtr]::Zero);Start-Sleep -Milliseconds 30}\nfunction K($k,$f){[D.U]::keybd_event($k,0,$f,[UIntPtr]::Zero);Start-Sleep -Milliseconds 20}\n`
    const to = (px, py) => `[void][D.U]::SetCursorPos(${Math.round(px)},${Math.round(py)});Start-Sleep -Milliseconds 40\n`
    const keys = combo => {
      const code = Object.hasOwn(WIN_KEYS, combo.key) ? WIN_KEYS[combo.key] : /^[a-z0-9]$/.test(combo.key) ? combo.key.toUpperCase().charCodeAt(0) : /^f([1-9]|1[0-2])$/.test(combo.key) ? 0x6f + Number(combo.key.slice(1)) : null
      if (code === null) throw new Error(`不认识这个按键：${combo.key}`)
      const mods = combo.mods.map(m => WIN_MODS[m]).filter(Boolean)
      return [...mods.map(m => `K ${m} 0`), `K ${code} 0`, `K ${code} 2`, ...mods.reverse().map(m => `K ${m} 2`)].join('\n')
    }
    let script
    if (op === 'type') {
      if (typeof text !== 'string' || !text) throw new Error('没有要输入的文字')
      script = `Add-Type -AssemblyName System.Windows.Forms\n$old=$null;try{$old=[System.Windows.Forms.Clipboard]::GetText()}catch{}\n[System.Windows.Forms.Clipboard]::SetText(${ps(text)})\n${keys({ key: 'v', mods: ['ctrl'] })}\nStart-Sleep -Milliseconds 300\nif($old){[System.Windows.Forms.Clipboard]::SetText($old)}`
    } else if (op === 'key') { const combo = keyCombo(text); if (!combo) throw new Error('没有按键名'); script = keys(combo) }
    else script = { move: () => to(x, y), click: () => to(x, y) + 'M 2\nM 4', double: () => to(x, y) + 'M 2\nM 4\nM 2\nM 4', right: () => to(x, y) + 'M 8\nM 16', drag: () => to(x, y) + 'M 2\n' + to(toX, toY) + 'M 4', scroll: () => (Number.isFinite(x) && Number.isFinite(y) ? to(x, y) : '') + `M 2048 ${-120 * Math.trunc(Number(amount) || 5)}` }[op]?.()
    if (!script) throw new Error('不支持这个操作')
    return done(await powershell(api + script, { timeoutMs: 30_000, sta: true }))
  }
  throw new Error('这台电脑还不支持操作鼠标键盘')
}

