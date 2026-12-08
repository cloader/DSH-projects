/** Read-only IMAP adapter for cloud connectors (Gmail app passwords, QQ/standard IMAP). Uses EXAMINE and BODY.PEEK. */
import { connect } from 'node:tls'
import { problem, sourceRecordFor } from './connector-adapters.js'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const imapDate = ms => { const d = new Date(ms + 8 * 3600_000);return `${String(d.getUTCDate()).padStart(2, '0')}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}` }
const quote = value => '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'

function decodeBytes(bytes, charset = 'utf-8') {
  try { return new TextDecoder(charset.toLowerCase().replace(/^gb2312$/, 'gbk')).decode(bytes) }
  catch { return new TextDecoder('utf-8').decode(bytes) }
}
export function decodeWords(text) {
  return String(text ?? '').replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (all, charset, kind, payload) => {
    try {
      const bytes = kind.toUpperCase() === 'B'
        ? Buffer.from(payload, 'base64')
        : Buffer.from(payload.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1')
      return decodeBytes(bytes, charset)
    } catch { return all }
  }).replace(/[\t ]+(?=\s)/g, '')
}
const qpBytes = text => Buffer.from(text.replace(/=\r?\n/g, '').replace(/=([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1')
const htmlText = html => String(html)
  .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()

function parseEntity(raw, depth = 0) {
  const split = raw.search(/\r?\n\r?\n/)
  const head = split === -1 ? raw : raw.slice(0, split)
  const body = split === -1 ? '' : raw.slice(split).replace(/^\r?\n\r?\n/, '')
  const headers = {}
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const at = line.indexOf(':')
    if (at > 0) headers[line.slice(0, at).toLowerCase()] = line.slice(at + 1).trim()
  }
  const type = (headers['content-type'] ?? 'text/plain').toLowerCase()
  const cte = (headers['content-transfer-encoding'] ?? '').toLowerCase()
  const charset = /charset\s*=\s*"?([^;"'\s]+)"?/i.exec(type)?.[1] ?? 'utf-8'
  if (type.startsWith('multipart/') && depth < 3) {
    const boundary = /boundary\s*=\s*"?([^";]+)"?/i.exec(type)?.[1]
    if (boundary) {
      const parts = body.split('--' + boundary).slice(1).filter(p => !p.startsWith('--')).map(p => p.replace(/^\r?\n/, '')).map(p => parseEntity(p, depth + 1))
      const chosen = parts.find(p => p.kind === 'plain' && p.text.trim()) ?? parts.find(p => p.kind === 'html' && p.text.trim())
      if (chosen) return chosen
    }
    return { kind: 'plain', text: '', subject: headers.subject, from: headers.from }
  }
  let bytes = Buffer.from(body, 'latin1')
  if (cte === 'base64') bytes = Buffer.from(body.replace(/\s+/g, ''), 'base64')
  else if (cte === 'quoted-printable') bytes = qpBytes(body)
  const text = decodeBytes(bytes, charset)
  return { kind: type.includes('html') ? 'html' : 'plain', text: type.includes('html') ? htmlText(text) : text.replace(/\r\n/g, '\n').trim(), subject: headers.subject, from: headers.from }
}

export function parseImapMessage(raw, internalDateLine, fallbackAt) {
  const entity = parseEntity(raw.toString('latin1'))
  const m = /INTERNALDATE "(\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}:\d{2}:\d{2}) ([+-]\d{4})"/.exec(internalDateLine ?? '')
  const month = m ? MONTHS.indexOf(m[2]) : -1
  const occurredAt = m && month >= 0
    ? Date.parse(`${m[3]}-${String(month + 1).padStart(2, '0')}-${m[1]}T${m[4]}${m[5].slice(0, 3)}:${m[5].slice(3)}`)
    : fallbackAt
  return {
    occurredAt,
    subject: decodeWords(entity.subject).replace(/\s+/g, ' ').trim() || '(无主题)',
    from: decodeWords(entity.from).replace(/\s+/g, ' ').trim(),
    text: entity.text.slice(0, 20000) || '(无正文)',
  }
}

export function imapSession({ host, port = 993, user, password, timeoutMs = 20_000, tlsConnect = connect }) {
  let socket, buffer = Buffer.alloc(0), waiter = null
  const fail = error => { const w = waiter;waiter = null;if (w) w.reject(error);socket?.destroy() }
  const pump = () => {
    if (!waiter) return
    const end = buffer.indexOf('\r\n')
    if (end === -1) return
    const line = buffer.subarray(0, end).toString('utf8')
    const literal = /\{(\d+)\}$/.exec(line)
    if (literal) {
      const size = Number(literal[1])
      if (buffer.length < end + 2 + size) return
      const bytes = buffer.subarray(end + 2, end + 2 + size)
      buffer = buffer.subarray(end + 2 + size)
      waiter.lines.push({ line, bytes })
      return pump()
    }
    buffer = buffer.subarray(end + 2)
    const w = waiter
    w.lines.push({ line })
    if (line.startsWith(w.tag + ' ')) { waiter = null;clearTimeout(w.timer);w.resolve(w.lines) }
    else if (line.startsWith('* BYE') && w.tag !== 'a9') fail(problem('邮箱服务器断开了连接'))
    else pump()
  }
  const command = (tag, text) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(problem('邮箱读取超时')), timeoutMs)
    waiter = { tag, lines: [], resolve, reject, timer }
    socket.write(tag + ' ' + text + '\r\n')
    pump()
  })
  return {
    async open() {
      socket = tlsConnect({ host, port, servername: host, rejectUnauthorized: true })
      socket.on('data', chunk => { buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);pump() })
      socket.on('error', error => fail(problem('邮箱连接失败：' + String(error?.code ?? error?.message ?? error).slice(0, 80))))
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => fail(problem('邮箱连接超时')), timeoutMs)
        waiter = { tag: '*', lines: [], resolve: () => { clearTimeout(timer);waiter = null;resolve() }, reject, timer }
        pump()
      })
      try { await command('a1', 'ID ("name" "dsh-projects" "version" "1.0")') } catch { /* optional */ }
      const login = await command('a2', `LOGIN ${quote(user)} ${quote(password)}`)
      if (!login.at(-1)?.line.startsWith('a2 OK')) throw problem('AUTHENTICATION_REQUIRED', '邮箱登录失败：请检查邮箱地址和应用专用密码')
      const examine = await command('a3', 'EXAMINE INBOX')
      if (!examine.at(-1)?.line.startsWith('a3 OK')) throw problem('PROVIDER_DATA', '无法以只读方式打开收件箱')
      return { uidValidity: examine.map(x => /\[UIDVALIDITY (\d+)\]/.exec(x.line)?.[1]).find(Boolean) ?? '0' }
    },
    async searchSince(ms) {
      const res = await command('a4', `UID SEARCH SINCE ${imapDate(ms)}`)
      const line = res.map(x => x.line).find(l => l.startsWith('* SEARCH'))
      return line ? line.slice(8).trim().split(/\s+/).filter(x => /^\d+$/.test(x)).map(Number) : []
    },
    async fetch(uids) {
      if (!uids.length) return []
      const res = await command('a5', `UID FETCH ${uids.join(',')} (UID INTERNALDATE BODY.PEEK[]<0.40000>)`)
      const out = []
      for (const item of res) {
        if (!item.bytes || !item.line.startsWith('* ')) continue
        const uid = Number(/UID (\d+)/.exec(item.line)?.[1])
        if (Number.isSafeInteger(uid)) out.push({ uid, internalDate: item.line, raw: item.bytes })
      }
      return out
    },
    close() { try { socket?.end('a9 LOGOUT\r\n') } catch { socket?.destroy() } },
  }
}

export async function imapConnectorPage(config, { cursor, since, now, token, tlsConnect = connect }) {
  const host = new URL(config.origin).hostname
  const session = imapSession({ host, port: 993, user: config.accountId, password: token, tlsConnect })
  try {
    const { uidValidity } = await session.open()
    const sameMailbox = cursor?.uidValidity === uidValidity
    const floor = sameMailbox && cursor.since ? cursor.since : since
    const uids = (await session.searchSince(floor))
      .filter(uid => !(sameMailbox && cursor.lastUid) || uid > cursor.lastUid)
      .sort((a, b) => a - b).slice(-20)
    const records = []
    for (const item of await session.fetch(uids)) {
      const parsed = parseImapMessage(item.raw, item.internalDate, now)
      if (parsed.occurredAt < since) continue
      records.push(sourceRecordFor(config, {
        id: `${uidValidity}:${item.uid}`, title: parsed.subject, occurredAt: parsed.occurredAt,
        text: parsed.text, truncated: parsed.text.length >= 20000, context: '发件人：' + (parsed.from || '未知发件人'),
      }))
    }
    records.sort((a, b) => a.occurredAt - b.occurredAt)
    return { records, cursor: { uidValidity, lastUid: uids.at(-1) ?? cursor?.lastUid ?? 0, since: Math.max(floor, now - 300_000) }, caughtUp: true, pollAfterMs: 90_000 }
  } finally { session.close() }
}
