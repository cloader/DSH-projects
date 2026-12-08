/**
 * The conversations the person had with Claude Code and Codex on this computer, and the notes those agents keep: listed,
 * searched and read. The records are far too big to hand out as files (hundreds of MB each, mostly machinery), so what
 * was said and done is taken out of them here. Keys are taken out of every text.
 */
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'
import * as zlib from 'node:zlib'
import { Refused, holdsKeys, inside, masked } from './paths.mjs'

const CHUNK = 4 * 1024 * 1024, EDGE = 512 * 1024, LINE_MAX = 48 * 1024 * 1024, TIME = 65_000
const LIST_MAX = 100, PAGE = 40, PAGE_MAX = 200, PAGE_CHARS = 9000, SAID = 4000, TOOL = 400, WHOLE = 400_000, NOTE_MAX = 2 * 1024 * 1024, PICTURES = 8, PICTURE_BYTES = 3.5 * 1024 * 1024
const NAMES = { claude: 'Claude Code', codex: 'Codex' }

const roots = home => ({ claude: [join(home, '.claude', 'projects')], codex: [join(home, '.codex', 'sessions'), join(home, '.codex', 'archived_sessions')] })
const noteRoots = home => ({ claude: join(home, '.claude', 'projects'), codex: join(home, '.codex', 'memories') })
const entries = dir => { try { return readdirSync(dir, { withFileTypes: true }) } catch { return [] } }

/** Every record file of one agent: { source, id, path, size, at, helper }. */
function records(home, source) {
  const out = []
  const walk = (dir, root, depth) => {
    for (const e of entries(dir)) {
      const path = join(dir, e.name)
      if (e.isDirectory()) { if (depth < 8 && e.name !== 'memory') walk(path, root, depth + 1); continue }
      const ending = /\.jsonl(\.zst)?$/.exec(e.name)?.[0]
      if (!e.isFile() || !ending) continue
      let info
      try { info = statSync(path) } catch { continue }
      const inner = relative(root, path).split(sep)
      out.push({ source, id: e.name.slice(0, -ending.length), path, packed: ending.endsWith('.zst'), size: info.size, at: info.mtimeMs, helper: source === 'claude' && (inner.includes('subagents') || e.name.startsWith('agent-')) })
    }
  }
  for (const root of roots(home)[source]) walk(root, root, 0)
  return out
}

/** Packed records (Codex packs the older ones) are opened whole; an older Node cannot. */
export const canUnpack = typeof zlib.zstdDecompressSync === 'function'
function unpacked(path) {
  if (!canUnpack) throw new Refused('这个对话是压缩过的，这台电脑上的 Node 太旧，打不开')
  return zlib.zstdDecompressSync(readFileSync(path), { maxOutputLength: 1024 * 1024 * 1024 })
}

/** The lines of a file, one by one, from its raw bytes; `each` returns false to stop. `skip` sees the first bytes and says which lines need not be read. */
function lines({ path, packed }, each, { skip, until = Infinity } = {}) {
  if (packed) {
    const all = unpacked(path)
    for (let start = 0; start < all.length;) {
      if (Date.now() > until) return false
      const end = all.indexOf(10, start), stop = end < 0 ? all.length : end, line = all.subarray(start, stop)
      if (line.length && line.length <= LINE_MAX && !skip?.(line) && each(line) === false) return true
      start = stop + 1
    }
    return true
  }
  const handle = openSync(path, 'r')
  try {
    const size = fstatSync(handle).size, buffer = Buffer.allocUnsafe(CHUNK)
    let rest = null, offset = 0, dropping = false
    while (offset < size) {
      if (Date.now() > until) return false
      const read = readSync(handle, buffer, 0, CHUNK, offset)
      if (!read) break
      offset += read
      let start = 0
      for (;;) {
        const end = buffer.indexOf(10, start)
        if (end < 0 || end >= read) break
        if (dropping) dropping = false
        else {
          const piece = buffer.subarray(start, end), line = rest ? Buffer.concat([rest, piece]) : piece
          if (line.length && !skip?.(line) && each(line) === false) return true
        }
        rest = null; start = end + 1
      }
      if (start < read && !dropping) {
        const piece = buffer.subarray(start, read)
        rest = rest ? Buffer.concat([rest, piece]) : Buffer.from(piece)
        if (rest.length > LINE_MAX || skip?.(rest)) { rest = null; dropping = true }
      }
    }
    if (rest?.length && !dropping && !skip?.(rest)) each(rest)
    return true
  } finally { closeSync(handle) }
}

/** Machinery that is most of a Claude Code record and says nothing. */
const MACHINERY = ['"type":"api-request', '"type":"file-history', '"type":"data-flow', '"type":"atis', '"type":"tools-used', '"type":"queue-operation', '"type":"progress'].map(s => Buffer.from(s))
const machinery = line => { const head = line.subarray(0, 64); return MACHINERY.some(m => head.includes(m)) }

const inTag = (text, name) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1].trim() ?? ''
const bare = text => String(text ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
/** What was said, without what the program wrapped around it. A command with a slash is kept in tags: its name and what was typed after it are the person's words. */
const plain = text => {
  const all = bare(text)
  if (/^<command-(name|message)>/.test(all)) return `${inTag(all, 'command-name')} ${inTag(all, 'command-args')}`.trim()
  return /^<(local-)?command-/.test(all) ? all.replace(/<(local-command-[a-z]+|command-[a-z]+)>[\s\S]*?<\/\1>/g, '').trim() : all
}
/** A command the person ran themselves in the conversation: what they typed, what came back, and what they wrote beside it. */
const ran = text => {
  const all = bare(text)
  if (!/^<bash-(input|stdout|stderr)>/.test(all)) return null
  const typed = inTag(all, 'bash-input'), back = [inTag(all, 'bash-stdout'), inTag(all, 'bash-stderr')].filter(Boolean).join('\n')
  return { typed: typed && `! ${typed}`, back, beside: all.replace(/<bash-(input|stdout|stderr)>[\s\S]*?<\/bash-\1>/g, '').trim() }
}
const brief = (value, max) => { let s; try { s = typeof value === 'string' ? value : JSON.stringify(value) } catch { s = '' } s = (s ?? '').replace(/\s+/g, ' ').trim(); return s.length > max ? s.slice(0, max) + '…' : s }
const textsOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(b => b && ['text', 'input_text', 'output_text'].includes(b.type)).map(b => b.text).filter(Boolean).join('\n') : ''

/** The pictures in a message: Claude Code keeps them as blocks, Codex as addresses that hold the picture. */
const picturesIn = content => (Array.isArray(content) ? content : []).flatMap(b => {
  if (b?.type === 'image' && b.source?.type === 'base64') return [{ type: b.source.media_type, data: b.source.data }]
  const held = b?.type === 'input_image' ? /^data:(image\/[a-z.+-]+);base64,/.exec(b.image_url ?? '') : null
  return held ? [{ type: held[1], data: b.image_url.slice(held[0].length) }] : []
})

/** What one line of a record says: entries { at, who, text, pictures? }. */
export const WHO = ['用户', 'AI', '工具', '返回', '摘要', '别的对话']
function said(source, e) {
  const out = [], add = (who, text, content) => {
    const pictures = picturesIn(content)
    if (text || pictures.length) out.push({ at: e.timestamp ?? null, who, text: [text, pictures.length ? `（图 ${pictures.length} 张）` : ''].filter(Boolean).join('\n'), ...(pictures.length ? { pictures } : {}) })
  }
  if (source === 'claude') {
    const from = e.origin?.kind ?? e.attachment?.origin?.kind
    if (from === 'task-notification') return out
    // What was typed while it was at work is kept as an attachment, not as a message.
    if (e.type === 'attachment') {
      const a = e.attachment ?? {}
      if (a.type === 'queued_command' && (a.commandMode ?? 'prompt') === 'prompt' && (from === 'peer' || !a.isMeta)) add(from === 'peer' ? '别的对话' : '用户', plain(textsOf(a.prompt)), a.prompt)
      else if (a.type === 'file' && (a.displayPath || a.filename)) add('用户', `（附件：${a.displayPath ?? a.filename}）`)
      return out
    }
    if (e.type === 'user' && e.message) {
      if (from === 'peer') { add('别的对话', plain(textsOf(e.message.content)), e.message.content); return out }
      if (e.isMeta) return out
      const content = e.message.content
      if (Array.isArray(content)) for (const b of content) if (b?.type === 'tool_result') add('返回', brief(textsOf(b.content), 20_000), b.content)
      const text = textsOf(content), own = ran(text)
      if (own) { add('用户', own.typed); add('返回', brief(own.back, 20_000)); add('用户', own.beside, content) }
      else add(e.isCompactSummary ? '摘要' : '用户', plain(text), content)
    } else if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
      for (const b of e.message.content) {
        if (b?.type === 'text') add('AI', plain(b.text))
        else if (b?.type === 'tool_use') add('工具', `${b.name} ${brief(b.input, 20_000)}`)
      }
    }
    return out
  }
  if (e.type !== 'response_item') return out
  const p = e.payload ?? {}
  if (p.type === 'message') {
    const text = textsOf(p.content)
    if (p.role === 'assistant') add('AI', plain(text))
    // What the program itself puts in front (its rules, the surroundings) is not something the person said.
    else if (p.role === 'user' && !/^\s*<(environment_context|user_instructions|permissions|turn_aborted|skill|INSTRUCTIONS)/i.test(text) && !/^# AGENTS\.md instructions/.test(text)) add('用户', plain(text), p.content)
  } else if (p.type === 'agent_message') add('别的对话', plain(textsOf(p.content)))
  else if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(p.type)) add('工具', `${p.name ?? p.type} ${brief(p.arguments ?? p.input ?? p.action, 20_000)}`)
  else if (['function_call_output', 'custom_tool_call_output', 'local_shell_call_output'].includes(p.type)) add('返回', brief(typeof p.output === 'string' ? p.output : p.output?.output ?? textsOf(p.output) ?? p.output, 20_000), p.output)
  return out
}

const parse = line => { try { return JSON.parse(line.toString('utf8')) } catch { return null } }

/** The beginning and the end of a record, as parsed lines. */
function edges({ path, packed, size }) {
  const each = list => list.map(l => { try { return l ? JSON.parse(l) : null } catch { return null } }).filter(Boolean)
  if (packed) { const all = unpacked(path); return { head: each(all.subarray(0, EDGE).toString('utf8').split('\n')), tail: each(all.subarray(Math.max(EDGE, all.length - EDGE)).toString('utf8').split('\n')) } }
  const handle = openSync(path, 'r')
  try {
    const take = (from, length) => { const b = Buffer.allocUnsafe(length), n = readSync(handle, b, 0, length, from); return b.subarray(0, n).toString('utf8').split('\n') }
    const head = take(0, Math.min(EDGE, size)), tail = size > EDGE ? take(Math.max(EDGE, size - EDGE), Math.min(EDGE, size - EDGE)) : []
    return { head: each(head), tail: each(tail) }
  } finally { closeSync(handle) }
}

const known = new Map()
/** What a conversation is about: where it was held, its title, when it began and was last added to. */
function about(record) {
  const key = `${record.path}|${record.size}|${record.at}`
  if (known.has(key)) return known.get(key)
  const { head, tail } = edges(record), all = [...head, ...tail]
  const meta = all.find(e => e.type === 'session_meta')?.payload
  let cwd = meta?.cwd ?? all.find(e => typeof e.cwd === 'string')?.cwd ?? ''
  // Rarely, the beginning is all machinery.
  if (!cwd) lines(record, line => { const e = parse(line); if (typeof e?.cwd === 'string') { cwd = e.cwd; return false } }, { skip: machinery, until: Date.now() + 2000 })
  const named = [...all].reverse().find(e => (e.type === 'custom-title' && e.customTitle) || (e.type === 'ai-title' && e.aiTitle) || (e.type === 'summary' && e.summary))
  const first = all.flatMap(e => said(record.source, e)).find(x => x.who === '用户')
  const began = all.find(e => e.timestamp)?.timestamp ?? null
  const value = { cwd, title: brief(named?.customTitle ?? named?.aiTitle ?? named?.summary ?? first?.text ?? '（没有标题）', 80), began, ended: new Date(record.at).toISOString() }
  if (known.size > 5000) known.clear()
  known.set(key, value)
  return value
}

function chosen(home, { source, about: wanted, helpers }) {
  if (source && !Object.hasOwn(NAMES, source)) throw new Refused('source 只有 claude 和 codex')
  const list = (source ? [source] : ['claude', 'codex']).flatMap(s => records(home, s)).filter(r => helpers === true || !r.helper)
  const key = String(wanted ?? '').trim().toLowerCase()
  const out = []
  for (const r of list.sort((a, b) => b.at - a.at)) {
    let info
    try { info = about(r) } catch { info = { cwd: '', title: '（打不开）', began: null, ended: new Date(r.at).toISOString(), closed: true } }
    if (!key || info.cwd.toLowerCase().includes(key) || info.title.toLowerCase().includes(key)) out.push({ ...r, ...info })
  }
  return out
}

const shown = r => ({ source: r.source, id: r.id, title: masked(r.title), folder: r.cwd, began: r.began, ended: r.ended, size: r.size, ...(r.helper ? { helper: true } : {}), ...(r.closed ? { closed: true } : {}) })

/** One record by its id. */
function found(home, { source, id }) {
  const wanted = String(id ?? '')
  const list = (source ? [source] : ['claude', 'codex']).filter(s => Object.hasOwn(NAMES, s)).flatMap(s => records(home, s)).filter(r => r.id === wanted)
  if (!list.length) throw new Refused('没有这个对话：先列出来，用列表里的编号')
  return list.sort((a, b) => b.size - a.size)[0]
}

const cut = (text, max) => text.length > max ? text.slice(0, max) + `…（这条共 ${text.length} 字）` : text
/** One entry with all of its text, and its pictures from the given one on, as far as they fit in one answer. */
function entire({ pictures = [], ...x }, first) {
  const fit = []
  let size = 0, at = first
  for (; at < pictures.length && fit.length < PICTURES; at++) {
    if (pictures[at].data.length > PICTURE_BYTES) { if (fit.length) break; at++; x = { ...x, text: `${x.text}\n（第 ${at} 张太大，没法带上）` }; break }
    if ((size += pictures[at].data.length) > PICTURE_BYTES) break
    fit.push(pictures[at])
  }
  return { ...x, text: cut(masked(x.text), WHOLE) + (at < pictures.length ? `\n（这里是第 ${first + 1}-${at} 张图，后面还有 ${pictures.length - at} 张，picture 填 ${at + 1} 接着看）` : ''), ...(fit.length ? { pictures: fit } : {}) }
}

export function chats(args = {}, { home = homedir() } = {}) {
  const until = Date.now() + TIME
  if (args.what === 'list') {
    const all = chosen(home, args), from = Math.max(0, Math.trunc(Number(args.from) || 0)), list = all.slice(from, from + LIST_MAX)
    return { total: all.length, from, chats: list.map(shown) }
  }
  if (args.what === 'search') {
    const query = String(args.query ?? '').trim()
    if (query.length < 2) throw new Refused('要找的字太短')
    const bytes = Buffer.from(query, 'utf8'), low = query.toLowerCase(), hits = []
    let looked = 0, more = false, cutShort = false
    const all = chosen(home, args), from = Math.max(0, Math.trunc(Number(args.from) || 0))
    for (const r of all.slice(from)) {
      if (Date.now() > until || hits.length >= 40) { more = true; break }
      looked++
      let n = -1, mine = 0
      if (r.closed) continue
      const through = lines(r, line => {
        const any = line.includes(bytes) || line.toString('utf8').toLowerCase().includes(low), e = parse(line)
        for (const x of e ? said(r.source, e) : []) {
          n++
          if (!any || mine >= 4) continue
          const at = x.text.toLowerCase().indexOf(low)
          if (at < 0 || x.who === '返回') continue
          mine++
          hits.push({ ...shown(r), n, who: x.who, at: x.at, text: masked(x.text.slice(Math.max(0, at - 120), at + 240)) })
        }
      }, { skip: machinery, until })
      if (!through) { more = true; cutShort = true }
    }
    // Where to go on: with the conversation it was in the middle of, unless that is the one it began with.
    const next = from + looked - (cutShort && looked > 1 ? 1 : 0)
    return { hits, looked, from, total: all.length, more, ...(more && next < all.length ? { next } : {}) }
  }
  if (args.what === 'read') {
    const r = found(home, args), info = about(r), tools = args.tools !== false, keep = []
    let n = 0
    const single = Number.isSafeInteger(args.n) ? args.n : null, only = args.only === undefined ? null : String(args.only)
    if (only !== null && !WHO.includes(only)) throw new Refused(`only 只有：${WHO.join('、')}`)
    const whole = lines(r, line => {
      const e = parse(line)
      if (!e || (e.isSidechain === true && !r.helper)) return
      for (const { pictures, ...x } of said(r.source, e)) { const entry = { n: n++, ...x }; if (single !== null ? entry.n === single : only !== null ? x.who === only : tools || ['用户', 'AI', '摘要', '别的对话'].includes(x.who)) keep.push(single !== null && pictures ? { ...entry, pictures } : entry) }
    }, { skip: machinery, until })
    if (single !== null) { if (!keep.length) throw new Refused('没有这一条'); return { ...shown({ ...r, ...info }), total: n, entries: keep.map(x => entire(x, Math.max(0, Math.trunc(Number(args.picture) || 1) - 1))) } }
    const before = Number.isSafeInteger(args.before) ? args.before : Infinity, most = Math.min(Math.max(Math.trunc(Number(args.limit) || PAGE), 1), PAGE_MAX)
    const mine = keep.filter(x => x.n < before), page = []
    let size = 0
    for (const x of mine.slice(-most).reverse()) {
      const text = cut(masked(x.text), ['工具', '返回'].includes(x.who) ? TOOL : SAID)
      if (page.length && size + text.length > PAGE_CHARS) break
      page.unshift({ ...x, text }); size += text.length
    }
    const left = mine.length - page.length
    return { ...shown({ ...r, ...info }), total: n, earlier: left, before: left ? page[0].n : null, entries: page, ...(whole ? {} : { partial: true }) }
  }
  if (args.what === 'notes') {
    const out = []
    for (const [source, root] of Object.entries(noteRoots(home))) {
      if (!existsSync(root)) continue
      const walk = (dir, depth) => { for (const e of entries(dir)) { const path = join(dir, e.name); if (e.isDirectory()) { if (depth < 4) walk(path, depth + 1); continue } const rel = relative(root, path).split(sep).join('/'); if (e.isFile() && /\.(md|txt)$/i.test(e.name) && (source === 'codex' || rel.includes('/memory/')) && !holdsKeys(rel)) { let size = 0; try { size = statSync(path).size } catch { continue } out.push({ source, path: `${source}/${rel}`, size }) } } }
      walk(root, 0)
    }
    const key = String(args.about ?? '').trim().toLowerCase()
    // A Claude Code folder is named after where it was held, with everything but letters and digits made a dash: matched by the conversations in it.
    const folders = key ? new Set(chosen(home, { source: 'claude', about: key, helpers: true }).map(r => relative(noteRoots(home).claude, r.path).split(sep)[0])) : null
    const list = folders ? out.filter(x => folders.has(x.path.split('/')[1]) || x.path.toLowerCase().includes(key)) : out
    return { total: list.length, notes: list.slice(0, 2000) }
  }
  if (args.what === 'note') {
    const [source, ...rest] = String(args.path ?? '').split('/'), root = Object.hasOwn(NAMES, source) ? noteRoots(home)[source] : null, rel = rest.join('/')
    if (!root || !rel || rest.includes('..') || !/\.(md|txt)$/i.test(rel) || (source === 'claude' && !rel.includes('/memory/')) || holdsKeys(rel)) throw new Refused('没有这份笔记：先列出来，用列表里的路径')
    let full
    try { full = realpathSync(join(root, rel)) } catch { throw new Refused('没有这份笔记：先列出来，用列表里的路径') }
    if (!inside(realpathSync(root), full) || !statSync(full).isFile() || statSync(full).size > NOTE_MAX) throw new Refused('没有这份笔记，或者太大')
    return { path: `${source}/${rel}`, text: masked(readFileSync(full, 'utf8')) }
  }
  throw new Refused('不支持这个操作')
}
