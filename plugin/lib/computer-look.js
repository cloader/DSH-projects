/**
 * v4 (2026-12-02): what an AI the owner uses on one of the owner's computers may look at, when the owner turned that on
 * for that computer: the other computers' allowed folders, this machine's, and the projects. Only looking. What each
 * computer gives out is decided there (its folders, no keys); this side only passes the question on.
 */
import { HOST } from './computers.js'
import { askComputer } from './computer-tools.js'
import { HUB_ID, HUB_SECTIONS, HUB_SECTION_LABEL } from './hub.js'
import { renderMemory } from './protocol.js'

const STATES = { open: '还没开始', working: '在做', blocked: '等你拍板', review_ready: '待验收', done: '已验收', failed: '没做成' }
const FILE_PIECE = 512 * 1024
const LOOKS = { list: ['path', 'from'], read: ['path', 'from', 'lines'], search: ['path', 'query', 'name'], tree: ['path'], bytes: ['path', 'offset', 'expectSize'] }
const TIMES = { search: 90_000, tree: 90_000 }
/** The conversations with Claude Code and Codex held on one of those computers (computer/chats.mjs), and the notes those keep. */
const CHATS = { list: ['about', 'source', 'helpers', 'from'], search: ['query', 'about', 'source', 'helpers', 'from'], read: ['id', 'source', 'before', 'limit', 'n', 'tools', 'only', 'picture'], notes: ['about'], note: ['path'] }
const CHAT_MAX = 100, SAID_MAX = 200_000, PAGE_MAX = 9000
const when = at => new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
const who = (project, author) => author?.kind === 'human' ? '用户' : author?.kind === 'system' ? '系统' : project.members.find(m => m.id === author?.id)?.name ?? '助理'

/** What the personal assistant keeps in mind; not what the owner told it to forget. */
const keptInMind = hub => [`# ${hub.name}`, '## 关于用户', ...hub.aboutOrder.map(id => hub.about.get(id)).filter(item => item.forgottenAt === null).map(item => `- ${item.text}`), '## 助理记住的事',
  ...HUB_SECTIONS.flatMap(s => (hub.hubMemory?.[s] ?? []).length ? [`### ${HUB_SECTION_LABEL[s]}`, ...hub.hubMemory[s].map(item => `- ${item.text}`)] : [])].join('\n')

export function computerLook({ computers, store, files, hubStore }) {
  /** The personal assistant counts as one of them: what was said with it, and what it keeps in mind. */
  const projectsFor = computer => [hubStore?.projects.get(HUB_ID), ...[...store.projects.values()].filter(p => !p.hub && !p.deletedAt)].filter(p => p && computers.allows(p, computer.id))
  const projectOf = (computer, ref) => {
    const wanted = String(ref ?? '').trim().toLowerCase(), all = projectsFor(computer)
    const found = all.find(p => p.id === ref) ?? all.find(p => p.name.toLowerCase() === wanted) ?? (all.filter(p => p.name.toLowerCase().includes(wanted) && wanted).length === 1 ? all.find(p => p.name.toLowerCase().includes(wanted)) : undefined)
    if (!found) throw new Error(`没有这个项目：${ref ?? ''}。能看的项目：${all.map(p => p.name).join('、') || '没有'}`)
    return found
  }
  /** The other computers open to every project, and this machine. */
  const placesFor = computer => [...computers.view().filter(c => c.id !== computer.id && c.open).map(c => ({ id: c.id, name: c.name, kind: c.kind, state: !c.online ? '没连上' : c.paused ? '已暂停' : '在线' })),
    ...(computers.host ? [{ id: HOST, name: computers.host.name, kind: '一直在线的总台', state: '在线' }] : [])]
  const foldersOf = id => computers.info(id)?.folders ?? []
  const placeOf = (computer, body) => {
    const all = placesFor(computer), wanted = String(body.place ?? '').trim().toLowerCase()
    const place = all.find(p => p.id === body.place || p.name.toLowerCase() === wanted) ?? (all.filter(p => p.kind.toLowerCase() === wanted).length === 1 ? all.find(p => p.kind.toLowerCase() === wanted) : undefined)
    if (!place) throw new Error(`没有这台电脑：${body.place ?? ''}。能看的：${all.map(p => p.name).join('、') || '没有'}`)
    const folders = foldersOf(place.id), label = String(body.folder ?? '').trim()
    const folder = label ? folders.find(f => f.label === label || f.id === label) : folders.length === 1 ? folders[0] : undefined
    if (!folder) throw new Error(label ? `「${place.name}」上没有放行「${label}」。放行的有：${folders.map(f => f.label).join('、') || '没有'}` : folders.length ? `要说看「${place.name}」的哪个文件夹：${folders.map(f => f.label).join('、')}` : `「${place.name}」上没有放行文件夹`)
    return { ...place, folder }
  }

  return async (computer, body) => {
    const op = body.op
    if (op === 'places') {
      return { places: placesFor(computer).map(p => ({ name: p.name, kind: p.kind, state: p.state, folders: foldersOf(p.id).map(f => f.label), ...(computers.info(p.id)?.chats ? { chats: true } : {}) })), projects: projectsFor(computer).map(p => ({ name: p.name, tasks: p.threadOrder.length, ...(p.hub ? { note: '用户和助理的对话，助理记住的事' } : {}) })) }
    }
    if (Object.hasOwn(LOOKS, op)) {
      const place = placeOf(computer, body), args = { base: { folder: place.folder.id } }
      for (const name of LOOKS[op]) if (body[name] !== undefined) args[name] = body[name]
      // Whatever the folder, what looks like a key in a text does not go out this way.
      args.mask = true
      return { place: place.name, folder: place.folder.label, ...await askComputer(computers, place.id, place.name, op, args, TIMES[op]) }
    }
    if (op === 'chats') {
      if (!Object.hasOwn(CHATS, body.what)) throw new Error('不支持这个操作')
      const all = placesFor(computer).filter(p => p.id !== HOST), wanted = String(body.place ?? '').trim().toLowerCase()
      const place = all.find(p => p.id === body.place || p.name.toLowerCase() === wanted) ?? (all.filter(p => p.kind.toLowerCase() === wanted).length === 1 ? all.find(p => p.kind.toLowerCase() === wanted) : undefined)
      if (!place) throw new Error(`没有这台电脑：${body.place ?? ''}。能看的：${all.map(p => p.name).join('、') || '没有'}`)
      const args = { what: body.what }
      for (const name of CHATS[body.what]) if (body[name] !== undefined) args[name] = body[name]
      return { place: place.name, ...await askComputer(computers, place.id, place.name, 'chats', args, 95_000) }
    }
    if (op === 'project') {
      const p = projectOf(computer, body.project)
      if (p.hub) return { name: p.name, text: keptInMind(p) }
      const threads = p.threadOrder.map(id => p.threads.get(id)).filter(Boolean)
      const all = [...p.decisions.values()], open = all.filter(d => d.chosen === null && !d.withdrawn), settled = all.filter(d => d.chosen !== null || d.withdrawn)
      const picked = d => d.withdrawn ? `作废${d.withdrawReason ? `（${d.withdrawReason}）` : ''}` : `定了：${d.options?.[d.chosen]?.label ?? d.chosen}`
      return { name: p.name, text: [
        `# ${p.name}`, p.instructions ? `## 项目说明\n${p.instructions}` : '',
        `## 任务（${threads.length}）\n${threads.map(t => `- ${t.title}：${STATES[t.state] ?? t.state}${t.summary ? `。${t.summary}` : ''}`).join('\n') || '（还没有）'}`,
        `## 等用户定的（${open.length}）\n${open.map(d => `- ${d.question}\n${(d.options ?? []).map((o, i) => `  ${i + 1}. ${o.label ?? o}`).join('\n')}`).join('\n') || '（没有）'}`,
        settled.length ? `## 已经定过或作废的（${settled.length}）\n${settled.map(d => `- ${d.question}\n  ${picked(d)}`).join('\n')}` : '',
        files ? `## 项目文件\n${files.list(p.id).map(f => `- ${f.path}（第 ${f.revision} 版，${f.size} 字节）`).join('\n') || '（没有）'}` : '',
        `## 项目记忆\n${renderMemory(p).trim()}`,
      ].filter(Boolean).join('\n\n') }
    }
    if (op === 'chat') {
      const p = projectOf(computer, body.project), ref = String(body.task ?? '').trim()
      const threads = p.threadOrder.map(id => p.threads.get(id)).filter(Boolean), like = threads.filter(t => t.title.toLowerCase().includes(ref.toLowerCase()))
      const thread = ref ? threads.find(t => t.id === ref) ?? threads.find(t => t.title === ref) ?? (like.length === 1 ? like[0] : undefined) : null
      if (thread === undefined) throw new Error(like.length > 1 ? `有 ${like.length} 个任务都带「${ref}」，写全标题：${like.map(t => t.title).slice(0, 20).join('、')}` : `「${p.name}」里没有这个任务：${ref}。有：${threads.map(t => t.title).slice(-40).join('、') || '还没有任务'}`)
      const before = Number.isSafeInteger(body.before) ? body.before : Infinity, most = Math.min(Math.max(Number.isSafeInteger(body.limit) ? body.limit : 40, 1), CHAT_MAX)
      // In a task, what was passed on to it or from it belongs to the story too.
      const passed = e => thread && e.type === 'relay.sent' && (e.toThreadId === thread.id || e.fromThreadId === thread.id), titleOf = id => id ? `任务「${p.threads.get(id)?.title ?? id}」` : '项目对话'
      const all = p.events.filter(e => e.seq < before && ((e.type === 'message.posted' && (e.threadId ?? null) === (thread?.id ?? null)) || passed(e))), shown = []
      let size = 0
      for (const e of all.slice(-most).reverse()) {
        const text = String(e.text ?? ''), files = (e.attachments ?? []).map(a => a?.path ?? a?.name).filter(Boolean)
        const line = `[${when(e.at)}] ${e.type === 'relay.sent' ? `${who(p, e.from)}转达（${titleOf(e.fromThreadId)} → ${titleOf(e.toThreadId)}）` : who(p, e.author)}：${text.length > SAID_MAX ? text.slice(0, SAID_MAX) + `…（这条共 ${text.length} 字）` : text}${files.length ? `\n（附件：${files.join('、')}）` : ''}`
        if (shown.length && size + line.length > PAGE_MAX) break
        shown.unshift({ seq: e.seq, line }); size += line.length
      }
      const earlier = shown.length < all.length
      return { text: [`# ${p.name}${thread ? `，任务「${thread.title}」` : '，项目对话'}`, thread ? `任务：${STATES[thread.state] ?? thread.state}${thread.summary ? `。${thread.summary}` : ''}${thread.brief ? `\n要做的：${thread.brief}` : ''}${thread.note ? `\n备注：${thread.note}` : ''}${thread.checklist?.length ? `\n怎么算完成：\n${thread.checklist.map(c => `${c.done ? '✓' : '○'} ${c.text}`).join('\n')}` : ''}` : '', shown.map(x => x.line).join('\n\n') || '（没有消息）', earlier ? `（还有 ${all.length - shown.length} 条更早的，before 填 ${shown[0].seq} 接着看）` : ''].filter(Boolean).join('\n\n'), before: earlier ? shown[0].seq : null }
    }
    if (op === 'file') {
      if (!files) throw new Error('项目文件服务尚未就绪')
      const p = projectOf(computer, body.project), { file, data, nextOffset } = await files.readChunk(p.id, { path: String(body.path ?? ''), offset: Number.isSafeInteger(body.offset) ? body.offset : 0 })
      return { path: file.path, revision: file.revision, size: file.size, sha256: file.sha256, data, nextOffset }
    }
    throw new Error('不支持这个操作')
  }
}
