/** This computer's own agents: which are here, and one round of a task carried out by one of them. */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { offLimits } from './limits.mjs'
import { MAC, WINDOWS, childEnv, commandLine, killPid, killTree, launch, output, searchPath, start, which } from './system.mjs'

const TOOLS = fileURLToPath(new URL('./tools.mjs', import.meta.url))
const MAX_ERROR = 4000, MAX_VALUE = 20_000
/** Agents that can keep writes inside one folder here by themselves. */
const LIMITS = { codex: true, claude: !WINDOWS }
const toml = value => JSON.stringify(String(value))

const path = settings => searchPath(settings.value.path)
export const findAgent = (settings, id) => find(settings, id)
const find = (settings, id) => { const pinned = settings.value.executables?.[id]; return which(typeof pinned === 'string' && pinned ? pinned : id, path(settings)) }

/** What is installed, its version, and (for Codex) the models this account offers. */
export async function detect(settings) {
  const found = {}
  for (const id of ['codex', 'claude']) {
    const file = find(settings, id)
    if (!file) continue
    try {
      const how = launch(file, ['--version']), v = await output(how.file, how.args, { env: childEnv(path(settings)), timeoutMs: 20_000 })
      if (!v.ok) continue
      const one = { version: (/\d+\.\d+[^\s)]*/.exec(v.out)?.[0] ?? v.out.trim()).slice(0, 40), limited: LIMITS[id] }
      if (id === 'codex') {
        const list = launch(file, ['debug', 'models']), m = await output(list.file, list.args, { env: childEnv(path(settings)), timeoutMs: 30_000, max: 16 * 1024 * 1024 })
        try { one.models = JSON.parse(m.out).models.filter(x => x.visibility === 'list' && x.slug).sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999)).map(x => x.slug).slice(0, 30) } catch { /* an older Codex, or not signed in */ }
      } else one.models = ['opus', 'sonnet', 'haiku']
      found[id] = one
    } catch { /* cannot be started here */ }
  }
  return found
}

const inline = value => typeof value === 'string' ? toml(value) : `{${Object.entries(value).map(([k, v]) => `${toml(k)}=${inline(v)}`).join(',')}}`
/** Codex's own limits for commands: writing in the folder, and nothing of the home folder that is off (limits.mjs) read. */
export function codexProfile(settings, cwd, home = homedir()) {
  const { off, tools } = offLimits(settings, cwd, home)
  const table = { ':root': 'read', ':workspace_roots': { '.': 'write' }, ':tmpdir': 'write', ':slash_tmp': 'write', ...Object.fromEntries(off.map(p => [p, 'deny'])), ...Object.fromEntries(tools.map(p => [p, 'read'])) }
  return `permissions.dsh.filesystem=${inline(table)}`
}

/** Does the Codex here know such limits? Older ones do not, and then only writing is limited. */
async function knowsProfiles(file, profile, cwd, env) {
  const how = launch(file, ['sandbox', '-P', 'dsh', '-c', profile, '-C', cwd, '--', '/usr/bin/true'])
  return (await output(how.file, how.args, { env, timeoutMs: 10_000 })).ok
}

/** The command of one round, with this computer's limits in it. What the other side sends never sets a limit. */
export function command({ runtime, settings, model, resume, pipe, token, runDir, profile = null, off = [], home = homedir(), node = process.execPath }) {
  const full = settings.value.level === 'full', tools = [TOOLS, pipe, token]
  if (runtime === 'codex') {
    const args = ['exec', ...(resume ? ['resume', resume] : []), '--json', '--skip-git-repo-check', ...(model ? ['-m', model] : [])]
    if (full) args.push('--dangerously-bypass-approvals-and-sandbox')
    else if (profile) args.push('-c', 'default_permissions="dsh"', '-c', profile, '-c', 'approval_policy="never"')
    else args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"', ...(WINDOWS ? ['-c', 'windows.sandbox="unelevated"'] : []))
    args.push('-c', `mcp_servers.mira-project.command=${toml(node)}`, '-c', `mcp_servers.mira-project.args=${JSON.stringify(tools)}`,
      // It must wait for the project tools, and may use them without asking: they only reach this one task.
      '-c', 'mcp_servers.mira-project.required=true', '-c', 'mcp_servers.mira-project.default_tools_approval_mode="approve"',
      '-c', 'mcp_servers.mira-project.startup_timeout_sec=30', '-c', 'mcp_servers.mira-project.tool_timeout_sec=180', '-')
    return { args, input: 'prompt' }
  }
  if (runtime === 'claude') {
    const config = join(runDir, 'mcp.json')
    mkdirSync(runDir, { recursive: true, mode: 0o700 })
    writeFileSync(config, JSON.stringify({ mcpServers: { 'mira-project': { command: node, args: tools } } }), { mode: 0o600 })
    const args = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--disallowedTools', 'AskUserQuestion', '--mcp-config', config, '--strict-mcp-config']
    if (full) args.push('--permission-mode', 'bypassPermissions')
    else {
      // Edits inside the folder need no question; its shell runs in Claude Code's own sandbox, and what that cannot hold is refused.
      // Settings of the folder or of the user could allow more, so only these count.
      args.push('--permission-mode', 'acceptEdits', '--setting-sources', '', '--allowedTools', ['mcp__mira-project', 'Read', 'Glob', 'Grep'].join(','),
        '--settings', JSON.stringify({ sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, ...(off.length && !WINDOWS ? { filesystem: { denyRead: off } } : {}) }, ...(off.length ? { permissions: { deny: off.map(p => relative(home, p).split(sep).join('/')).flatMap(p => [`Read(~/${p})`, `Read(~/${p}/**)`]) } } : {}) }))
      if (WINDOWS) args.push('--disallowedTools', 'Bash', 'PowerShell')
    }
    if (model) args.push('--model', model)
    if (resume) args.push('--resume', resume)
    return { args, input: 'claude' }
  }
  throw new Error('不认识这个执行者')
}

const short = value => { const text = JSON.stringify(value); return text.length <= MAX_VALUE ? value : { tool: value?.tool ?? value?.type ?? '…', cut: text.slice(0, MAX_VALUE) } }

/** Reads one agent's reports and says what they mean; `report` gets { t, … }, `end` is the outcome. */
export function reader(runtime, report) {
  const state = { output: '', failure: '', finished: false, started: false }
  const began = () => { if (!state.started) { state.started = true; report({ t: 'started' }) } }
  const codex = event => {
    if (event.type !== 'error' && event.type !== 'turn.failed') { if (event.type !== 'thread.started' && event.type !== 'turn.started') began() }
    if (event.type === 'thread.started' && event.thread_id) report({ t: 'session', id: String(event.thread_id) })
    if (event.type === 'item.completed') {
      const item = event.item ?? {}
      if (item.type === 'agent_message' || item.item_type === 'agent_message') { if (item.text) state.output = item.text }
      else if (item.type !== 'error') report({ t: 'tool', value: short(item) })
    }
    if (event.type === 'turn.failed') state.failure = event.error?.message || 'Codex 返回了错误'
    if (event.type === 'error') state.failure = event.message || state.failure
    // A connection it picked up again by itself is reported as an error too; the turn's own last word decides.
    if (event.type === 'turn.completed') { state.failure = ''; state.finished = true }
  }
  const claude = (event, reply) => {
    if (event.session_id) report({ t: 'session', id: String(event.session_id) })
    if (event.type === 'assistant') {
      began()
      for (const block of event.message?.content ?? []) {
        if (block.type === 'text' && block.text) state.output = block.text
        if (block.type === 'tool_use') report({ t: 'tool', value: short({ tool: block.name, input: block.input }) })
      }
    }
    // Asked about something its limits do not already allow: nobody is there to say yes.
    if (event.type === 'control_request') reply({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: { behavior: 'deny', message: '这台电脑只允许在项目文件夹里改东西' } } })
    if (event.type === 'result') { state.finished = true; if (event.result) state.output = event.result; if (event.is_error) state.failure = event.result || 'Claude Code 返回了错误' }
  }
  return { state, take: (event, reply) => runtime === 'codex' ? codex(event) : claude(event, reply) }
}

const NAMES = { codex: 'Codex', claude: 'Claude Code' }

/** Agents an earlier run of this program left behind: stopped, when they are still the ones it started. */
export async function stopLeftovers(dir) {
  let names = []
  try { names = readdirSync(dir) } catch { /* none */ }
  let stopped = 0
  for (const name of names) {
    try {
      const { pid, mark } = JSON.parse(readFileSync(join(dir, name, 'pid.json'), 'utf8'))
      if (typeof mark === 'string' && mark.length > 8 && (await commandLine(pid)).includes(mark)) { await killPid(pid); stopped++ }
    } catch { /* nothing was started, or it is gone */ }
  }
  rmSync(dir, { recursive: true, force: true })
  return stopped
}

/** One round: start the agent in the folder, report what it does, and say how it ended. */
export function runTurn({ runtime, settings, prompt, model, resume, cwd, pipe, token, runDir, timeoutMs, inactivityMs, report }) {
  let child = null, stopped = null
  const done = (async () => {
    const name = NAMES[runtime] ?? runtime, file = find(settings, runtime)
    if (!file) return { ok: false, error: `这台电脑上没有 ${name}` }
    const sessions = new Set(), { state, take } = reader(runtime, event => {
      if (event.t === 'session') { if (sessions.has(event.id)) return; sessions.add(event.id) }
      report(event)
    })
    try {
      const env = childEnv(path(settings)), held = MAC && settings.value.level !== 'full'
      let profile = held && runtime === 'codex' ? codexProfile(settings, cwd) : null
      if (profile && !await knowsProfiles(file, profile, cwd, env)) profile = null
      if (stopped) return { ok: false, error: stopped, started: false }
      const { args, input } = command({ runtime, settings, model, resume, pipe, token, runDir, profile, off: runtime === 'claude' && settings.value.level !== 'full' ? offLimits(settings, cwd, homedir()).off : [] })
      const how = launch(file, args)
      child = start(how.file, how.args, { cwd, env })
      // Should this program be killed, the next one finds the agent by this and stops it: two must not work on one task.
      mkdirSync(runDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(runDir, 'pid.json'), JSON.stringify({ pid: child.pid, mark: runtime === 'codex' ? token : runDir }), { mode: 0o600 })
      let err = '', timer, quiet
      const stop = why => { stopped ??= why; killTree(child) }
      const heard = () => { clearTimeout(quiet); quiet = setTimeout(() => stop(`${name} 太久没有动静，已经停下`), inactivityMs) }
      timer = setTimeout(() => stop(`${name} 超时，已经停下`), timeoutMs)
      heard()
      child.stdin.on('error', () => {})
      const reply = message => { try { child.stdin.write(JSON.stringify(message) + '\n') } catch { /* it has ended */ } }
      if (input === 'prompt') child.stdin.end(prompt)
      else reply({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', part => { err = (err + part).slice(-MAX_ERROR) })
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
      lines.on('line', line => {
        heard()
        if (!line.trim()) return
        let event
        try { event = JSON.parse(line) } catch { return }
        take(event, reply)
        if (runtime === 'claude' && event.type === 'result') child.stdin.end()
      })
      const code = await new Promise(go => { child.once('error', error => { err += String(error?.message ?? error); go(-1) }); child.once('close', c => go(c ?? -1)) })
      clearTimeout(timer); clearTimeout(quiet)
      // Told to stop: over when the commands it had started are gone too.
      if (stopped) await killTree(child)
      if (stopped) return { ok: false, error: stopped, started: true }
      if (state.failure) return { ok: false, error: state.failure.slice(0, MAX_ERROR), started: state.started }
      if (code !== 0) return { ok: false, error: `${name} 没跑起来（${code}）${err.trim() ? `：${err.trim().slice(-1500)}` : ''}`, started: state.started }
      if (!state.finished && runtime === 'claude') return { ok: false, error: `${name} 没有返回完整回合`, started: state.started }
      return { ok: true, output: state.output.slice(0, 100_000) }
    } catch (error) { return { ok: false, error: String(error?.message ?? error).slice(0, MAX_ERROR), started: state.started } }
    finally { rmSync(runDir, { recursive: true, force: true }) }
  })()
  return { done, stop: why => { stopped ??= why || '这一轮停下了'; killTree(child) } }
}
