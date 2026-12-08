/** Read-only HTTP adapters. Provider continuation URLs are private state, never evidence. */
import { createHash } from 'node:crypto'
import { imapConnectorPage } from './connector-imap.js'
export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function problem(code, message, retryMs) { const e = Error(message);e.code = code;e.retryMs = retryMs;return e }
const validTime = value => { const t = typeof value === 'number' ? value : Date.parse(value);if (!Number.isSafeInteger(t) || t < 1 || t > 8640000000000000) throw problem('PROVIDER_DATA','来源时间无效');return t }
const plain = (value, limit = 20000) => { if (typeof value !== 'string' || !value.isWellFormed()) throw problem('PROVIDER_DATA','来源正文无效');return value.slice(0,limit).toWellFormed() }
const externalId = value => { if (typeof value !== 'string' || !value || value.length > 1024 || !value.isWellFormed() || /[\x00-\x1f]/.test(value)) throw problem('PROVIDER_DATA','来源记录身份无效');return value }
export function providerURL(config, value, endpoint) {
  let url
  try { url = new URL(value) } catch { throw problem('PROVIDER_DATA','来源分页地址无效') }
  if (url.origin !== config.origin || url.pathname !== endpoint || url.username || url.password || url.hash) throw problem('PROVIDER_DATA','来源分页地址越出已选范围')
  return url.href
}
async function jsonRequest(url, { token, fetcher, signal, now, headers = {} }) {
  const response = await fetcher(url, { method:'GET', headers:{ Authorization:'Bearer '+token, ...headers }, redirect:'error', signal })
  if (!response.ok) {
    await response.body?.cancel().catch(()=>{})
    const raw = response.headers.get('retry-after'), seconds = /^\d+$/.test(raw || '') ? Number(raw)*1000 : Date.parse(raw || '')-now
    const wait = Number.isFinite(seconds) ? Math.max(1000,Math.min(seconds,3600000)) : undefined
    throw problem([401,403].includes(response.status)?'AUTHENTICATION_REQUIRED':response.status===410?'CURSOR_EXPIRED':response.status===429?'RATE_LIMITED':'PROVIDER_HTTP', [401,403].includes(response.status)?'来源凭据不可用或权限不足':response.status===429?'来源限流，等待后重试':'来源服务暂时不可用', wait)
  }
  const pieces=[];let length=0
  if (!response.body) throw problem('PROVIDER_DATA','来源响应为空')
  for await(const chunk of response.body) { length+=chunk.length;if(length>2*1024*1024) { await response.body.cancel().catch(()=>{});throw problem('PROVIDER_DATA','单页来源资料过大，未推进游标') }pieces.push(chunk) }
  try { return JSON.parse(Buffer.concat(pieces).toString('utf8')) } catch { throw problem('PROVIDER_DATA','来源响应不是有效JSON') }
}
// Reuse Mira's lark-raw-context text/title and locale selection convention, with bounded traversal.
function larkText(value) {
  let nodes=0,length=0;const parts=[]
  const add=text=>{if(typeof text!=='string'||!text.isWellFormed())throw problem('PROVIDER_DATA','飞书正文格式无效');if(length<=20000){parts.push(text.slice(0,20001-length).toWellFormed());length+=text.length+1}}
  const walk=(node,depth=0)=>{
    if(++nodes>5000||depth>24)throw problem('PROVIDER_DATA','飞书正文结构过大')
    if(!node||typeof node!=='object')return
    if(Array.isArray(node)){for(const child of node)walk(child,depth+1);return}
    if(typeof node.text==='string'){add(node.text);return}
    if(typeof node.title==='string')add(node.title)
    for(const key of ['post','zh_cn','en_us','content','elements'])if(node[key]&&typeof node[key]==='object'){walk(node[key],depth+1);return}
    for(const [key,child] of Object.entries(node))if(!['title','href','image_key','file_key'].includes(key))walk(child,depth+1)
  }
  walk(value);return parts.join('\n').slice(0,20001).toWellFormed()
}
export function sourceRecordFor(config, {id,title,text,occurredAt,deleted=false,truncated=false,context=''}) {
  return { externalId:externalId(id), title:plain(title,300), text:plain(text), occurredAt:validTime(occurredAt), deleted:deleted===true, truncated:truncated===true,
    source:config.provider==='feishu-chat'?'lark':'email', context:plain(context,500), ...(config.provider==='feishu-chat'?{upstreamRef:'lark:'+id}:{}), trust:'external' }
}
export async function connectorPage(config, { cursor, since, now, token, fetch:fetcher=fetch, signal, tlsConnect }) {
  if (config.provider === 'imap-mail') return imapConnectorPage(config, { cursor, since, now, token, tlsConnect })
  if (config.provider === 'gmail') return gmailPage(config, { cursor, since, now, token, fetcher, signal })
  if (config.provider === 'qq-mail') return qqMailPage(config, { cursor, since, now, token, fetcher, signal })
  const request = url => jsonRequest(url,{token,fetcher,signal,now,headers:config.provider==='graph-mail'?{Prefer:'outlook.body-content-type="text"'}:{}})
  if (config.provider==='graph-mail') {
    const me = await request(config.origin+'/v1.0/me?$select=id')
    if (me.id !== config.accountId) throw problem('AUTHENTICATION_REQUIRED','来源凭据与所选邮箱身份不符')
    const endpoint='/v1.0/me/mailFolders/inbox/messages/delta'
    const initial=new URL(config.origin+endpoint);initial.searchParams.set('$select','id,subject,body,from,receivedDateTime,lastModifiedDateTime');initial.searchParams.set('$filter','receivedDateTime ge '+new Date(since).toISOString());initial.searchParams.set('$top','50')
    const page=await request(cursor?.url?providerURL(config,cursor.url,endpoint):initial.href)
    if (!Array.isArray(page.value)||page.value.length>1000||Boolean(page['@odata.nextLink'])===Boolean(page['@odata.deltaLink'])) throw problem('PROVIDER_DATA','邮件增量响应缺少有效分页游标')
    const url=providerURL(config,page['@odata.nextLink']||page['@odata.deltaLink'],endpoint)
    if(page['@odata.nextLink']&&url===cursor?.url)throw problem('PROVIDER_DATA','邮件分页游标没有前进')
    const records=page.value.map(m=>{
      if(m['@removed'])return sourceRecordFor(config,{id:m.id,title:'已删除的邮件',text:'',occurredAt:now,deleted:true})
      if(m.body?.contentType?.toLowerCase()!=='text')throw problem('PROVIDER_DATA','邮箱未返回纯文本正文，未推进游标')
      const name=m.from?.emailAddress?.name || m.from?.emailAddress?.address || '未知发件人',body=plain(m.body.content,20001)
      return sourceRecordFor(config,{id:m.id,title:plain(m.subject||'无主题',300),text:body,occurredAt:validTime(m.receivedDateTime),truncated:body.length>20000,context:'发件人：'+plain(name,200)})
    })
    return {records,cursor:{url},caughtUp:Boolean(page['@odata.deltaLink'])}
  }
  const endpoint='/open-apis/im/v1/messages', windowStart=cursor?.windowStart ?? since, windowEnd=cursor?.windowEnd ?? now
  const url=new URL(config.origin+endpoint)
  for(const [key,value] of Object.entries({container_id_type:'chat',container_id:config.chatId,start_time:Math.floor(windowStart/1000),end_time:Math.ceil(windowEnd/1000),sort_type:'ByCreateTimeAsc',page_size:50,...(cursor?.pageToken?{page_token:cursor.pageToken}:{})}))url.searchParams.set(key,String(value))
  const page=await request(url.href)
  if(page.code!==0)throw problem([99991663,99991664,99991668,99991672].includes(page.code)?'AUTHENTICATION_REQUIRED':page.code===99991400?'RATE_LIMITED':'PROVIDER_DATA','飞书来源读取未成功')
  if(!Array.isArray(page.data?.items)||page.data.items.length>1000||typeof page.data.has_more!=='boolean'||page.data.has_more&&(typeof page.data.page_token!=='string'||!page.data.page_token||page.data.page_token.length>8192||page.data.page_token===cursor?.pageToken))throw problem('PROVIDER_DATA','飞书来源分页响应无效')
  const records=page.data.items.map(m=>{
    if(m.chat_id!==config.chatId)throw problem('PROVIDER_DATA','飞书响应越出所选会话')
    let text='',truncated=false
    if(m.deleted!==true) {
      if(['text','post'].includes(m.msg_type)) { let content;try{content=JSON.parse(m.body.content)}catch{throw problem('PROVIDER_DATA','飞书正文格式无效')}text=m.msg_type==='text'?plain(content.text,20001):larkText(content) }
      else text='['+plain(m.msg_type||'未知',80)+'消息；此类型正文尚未读取]'
      truncated=text.length>20000
    }
    return sourceRecordFor(config,{id:m.message_id,title:'飞书消息',text,occurredAt:validTime(Number(m.create_time)),deleted:m.deleted===true,truncated,context:'会话：'+config.chatId+' · 发件人：'+plain(m.sender?.id||'未知',200)})
  })
  const more=page.data.has_more, next=more?{windowStart,windowEnd,pageToken:page.data.page_token}:{windowStart:Math.max(since,windowEnd-300000)}
  return {records,cursor:next,caughtUp:!more}
}

function stripHtml(html) {
  return String(html ?? '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}
const base64url = value => Buffer.from(String(value ?? '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
function gmailBody(part) {
  if (!part || typeof part !== 'object') return ''
  if (part.mimeType === 'text/plain' && part.body?.data) return base64url(part.body.data)
  for (const child of part.parts ?? []) { const text = gmailBody(child);if (text) return text }
  if (part.mimeType === 'text/html' && part.body?.data) return stripHtml(base64url(part.body.data))
  return part.body?.data ? base64url(part.body.data) : ''
}

async function gmailPage(config, { cursor, since, now, token, fetcher, signal }) {
  const request = (path, params) => {
    const url = new URL(config.origin + path)
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
    return jsonRequest(url.href, { token, fetcher, signal, now })
  }
  const profile = await request('/gmail/v1/users/me/profile')
  if (String(profile?.emailAddress ?? '').toLowerCase() !== config.accountId.toLowerCase()) throw problem('AUTHENTICATION_REQUIRED', '来源凭据与所选邮箱身份不符')
  const mode = cursor?.pageToken ? cursor.mode : cursor?.historyId ? 'history' : 'list'
  let page
  if (mode === 'history') {
    try { page = await request('/gmail/v1/users/me/history', { startHistoryId: cursor.historyId, historyTypes: 'messageAdded', labelId: 'INBOX', maxResults: 50, pageToken: cursor?.pageToken }) }
    catch (error) { if (/404/.test(error.message)) throw problem('CURSOR_EXPIRED', '邮件增量记录已过期');throw error }
  } else {
    page = await request('/gmail/v1/users/me/messages', { labelIds: 'INBOX', q: 'after:' + Math.floor(since / 1000), maxResults: 50, pageToken: cursor?.pageToken })
  }
  const ids = [...new Set(mode === 'history'
    ? (page.history ?? []).flatMap(h => (h.messagesAdded ?? []).map(x => x?.message?.id)).filter(Boolean)
    : (page.messages ?? []).map(m => m?.id).filter(Boolean))].slice(0, 50)
  const records = []
  for (const id of ids) {
    const m = await request('/gmail/v1/users/me/messages/' + encodeURIComponent(id), { format: 'full' })
    const headers = Object.fromEntries((m.payload?.headers ?? []).map(h => [String(h.name).toLowerCase(), h.value]))
    const occurredAt = validTime(Number(m.internalDate))
    const text = plain(gmailBody(m.payload) || m.snippet || '', 20001)
    records.push(sourceRecordFor(config, { id: m.id, title: plain(headers.subject || '无主题', 300), text, occurredAt, truncated: text.length > 20000, context: '发件人：' + plain(headers.from || '未知发件人', 200) }))
  }
  const historyId = String(page.historyId ?? cursor?.historyId ?? profile.historyId ?? '')
  const next = page.nextPageToken ? { mode, historyId, pageToken: String(page.nextPageToken) } : { historyId }
  return { records: records.filter(r => r.occurredAt >= since), cursor: next, caughtUp: !page.nextPageToken }
}

function qqUnwrap(value) {
  let node = value
  const parse = text => { try { return JSON.parse(text) } catch { return text } }
  for (let depth = 0; depth < 8; depth++) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return node ?? {}
    if (node.aliases !== undefined || node.messages !== undefined || node.message_id !== undefined || node.subject !== undefined) return node
    if (node.data === undefined) return node
    node = typeof node.data === 'string' ? parse(node.data) : node.data
  }
  return node ?? {}
}
function qqMessages(body) {
  if (Array.isArray(body)) return body
  for (const key of ['messages', 'data', 'items', 'list']) if (Array.isArray(body?.[key])) return body[key]
  return []
}
function qqAddress(value) {
  if (!value) return ''
  if (typeof value === 'string') return value
  return `${value.name || value.display_name || ''}${value.email || value.address ? ` <${value.email || value.address}>` : ''}`.trim()
}
function qqBusinessCode(value) {
  if (!value || typeof value !== 'object') return null
  if (typeof value.code === 'number' && value.code !== -32000) return value.code
  for (const key of ['error', 'data']) if (value[key]) { const found = qqBusinessCode(typeof value[key] === 'string' ? JSON.parse(value[key]) : value[key]);if (found) return found }
  if (typeof value.message === 'string' && value.message.trim().startsWith('{')) { try { return qqBusinessCode(JSON.parse(value.message)) } catch { return null } }
  return null
}

async function qqMailPage(config, { cursor, since, now, token, fetcher, signal }) {
  let sessionId = null, protocol = '2025-06-18', nextId = 1
  const call = async (method, params) => {
    const id = nextId++
    const headers = { Authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': protocol }
    if (sessionId) headers['Mcp-Session-Id'] = sessionId
    const response = await fetcher(config.origin + '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), redirect: 'error', signal })
    if (response.status === 401) { await response.body?.cancel().catch(() => {});throw problem('AUTHENTICATION_REQUIRED', 'QQ 邮箱授权已失效，请重新授权') }
    if (response.status === 429) { await response.body?.cancel().catch(() => {});throw problem('RATE_LIMITED', 'QQ 邮箱限流，等待后重试', 300000) }
    if (!response.ok) { await response.body?.cancel().catch(() => {});throw problem('PROVIDER_HTTP', 'QQ 邮箱服务暂时不可用') }
    sessionId = response.headers.get('mcp-session-id') ?? sessionId
    const text = await response.text()
    let payload
    if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
      for (const block of text.split(/\r?\n\r?\n/)) {
        const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n')
        if (!data) continue
        try { const parsed = JSON.parse(data);if (parsed.id === id || parsed.result !== undefined || parsed.error !== undefined) payload = parsed } catch { /* partial event */ }
      }
    } else { try { payload = JSON.parse(text) } catch { throw problem('PROVIDER_DATA', 'QQ 邮箱返回的不是有效 JSON') } }
    if (!payload || payload.error) {
      const code = qqBusinessCode(payload?.error)
      if (code === 40101 || code === 40301 || code === 403) throw problem('AUTHENTICATION_REQUIRED', 'QQ 邮箱授权失效或缺少只读权限')
      throw problem('PROVIDER_DATA', 'QQ 邮箱读取未成功')
    }
    const result = payload.result
    if (method === 'tools/call') {
      const blocks = Array.isArray(result?.content) ? result.content : []
      const joined = blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n')
      let data = joined
      try { data = JSON.parse(joined) } catch { /* plain text */ }
      if (result?.isError || data?.error) {
        const code = qqBusinessCode(data)
        if (code === 40101 || code === 40301 || code === 403) throw problem('AUTHENTICATION_REQUIRED', 'QQ 邮箱授权失效或缺少只读权限')
        throw problem('PROVIDER_DATA', 'QQ 邮箱工具读取未成功')
      }
      return data
    }
    return result
  }
  const tool = async (name, args) => qqUnwrap(await call('tools/call', { name, arguments: args }))
  const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dsh-projects', version: '1.0.0' } })
  if (init?.protocolVersion) protocol = init.protocolVersion
  const me = await tool('GetMe', {})
  const aliases = Array.isArray(me.aliases) ? me.aliases : []
  const primary = aliases.find(a => a?.is_primary === true) ?? aliases[0] ?? {}
  if (String(primary.email ?? '').toLowerCase() !== config.accountId.toLowerCase() && primary.alias_id !== config.accountId) throw problem('AUTHENTICATION_REQUIRED', '来源凭据与所选邮箱身份不符')
  const aliasId = cursor?.aliasId ?? primary.alias_id
  const listed = await tool('ListMessages', { ...(aliasId ? { alias_id: aliasId } : {}), dir: 'inbox', limit: 50, after: new Date(cursor?.since ?? since).toISOString() })
  const seen = new Set(cursor?.seen ?? [])
  const fresh = qqMessages(listed)
    .map(m => ({ id: m.message_id || m.id, at: Date.parse(m.created_at || m.date || m.sent_at || m.received_at || ''), summary: m }))
    .filter(m => m.id && Number.isFinite(m.at) && m.at >= since && !seen.has(m.id))
    .sort((a, b) => a.at - b.at || String(a.id).localeCompare(String(b.id))).slice(0, 20)
  const records = []
  for (const { id, at, summary } of fresh) {
    const detail = qqUnwrap(await tool('GetMessage', { ...(aliasId ? { alias_id: aliasId } : {}), message_id: id }))
    const rawBody = detail.body ?? detail.body_text ?? detail.text ?? detail.content ?? summary.snippet ?? ''
    const isHtml = String(detail.body_format ?? '').toUpperCase() === 'HTML' || /<\s*(!doctype|html|body|div|p|table)[\s>]/i.test(String(rawBody).slice(0, 400))
    const text = plain(isHtml ? stripHtml(rawBody) : String(rawBody), 20001)
    const files = Array.isArray(detail.attachments) && detail.attachments.length ? '\n附件：' + detail.attachments.map(a => a.filename || a.name || '未命名').join('、') : ''
    records.push(sourceRecordFor(config, {
      id: String(detail.message_id ?? id), title: plain(detail.subject || summary.subject || '无主题', 300),
      text: plain(text + files, 20001), occurredAt: validTime(Date.parse(detail.created_at || detail.date || detail.sent_at || detail.received_at || '') || at),
      truncated: text.length > 20000, context: '发件人：' + plain(qqAddress(detail.from ?? summary.from ?? detail.sender) || '未知发件人', 200),
    }))
  }
  const newest = records.reduce((max, r) => Math.max(max, r.occurredAt), cursor?.since ?? since)
  return {
    records: records.filter(r => r.occurredAt >= since),
    cursor: { aliasId, since: Math.max(since, newest - 600_000), seen: [...new Set([...(cursor?.seen ?? []), ...fresh.map(m => m.id)])].slice(-200) },
    caughtUp: true, pollAfterMs: 90_000,
  }
}
