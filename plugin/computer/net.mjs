/**
 * Talking to DSH-projects: JSON over HTTPS, always from here outwards. When the computer goes out through a proxy (the
 * system's own setting or the usual environment names), so does this; whichever way worked last is tried first.
 */
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { systemProxies } from './system.mjs'

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/
const MAX_REPLY = 8 * 1024 * 1024

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

function proxyOf(value) {
  if (!value) return null
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(value) ? value : `http://${value}`)
    return url.protocol === 'http:' ? url : null
  } catch { return null }
}

function tunnel(proxy, host, port, timeoutMs) {
  return new Promise((done, fail) => {
    const auth = proxy.username ? { 'proxy-authorization': 'Basic ' + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64') } : {}
    const request = http.request({ host: proxy.hostname, port: Number(proxy.port) || 80, method: 'CONNECT', path: `${host}:${port}`, headers: { host: `${host}:${port}`, ...auth }, agent: false })
    request.setTimeout(timeoutMs, () => request.destroy(new Error('代理没有回应')))
    request.once('connect', (response, socket) => response.statusCode === 200 ? done(socket) : (socket.destroy(), fail(new Error(`代理拒绝了连接（${response.statusCode}）`))))
    request.once('error', fail)
    request.end()
  })
}

export class Net {
  constructor({ base, key = () => '', proxies = systemProxies, env = process.env }) {
    this.base = new URL(base)
    this.key = key
    this.proxies = proxies
    this.env = env
    this.last = null
    this.known = { at: 0, list: [] }
  }

  /** The ways out to try, best first: null is straight. */
  async ways() {
    if (LOOPBACK.test(this.base.hostname) || this.base.protocol !== 'https:') return [null]
    if (Date.now() - this.known.at > 60_000) {
      const named = [this.env.HTTPS_PROXY, this.env.https_proxy, this.env.ALL_PROXY, this.env.all_proxy].map(proxyOf).filter(Boolean)
      let system = []
      try { system = (await this.proxies()).map(proxyOf).filter(Boolean) } catch { /* none set */ }
      const seen = new Set()
      this.known = { at: Date.now(), list: [...named, ...system].filter(p => !seen.has(p.href) && seen.add(p.href)) }
    }
    const list = [...this.known.list, null]
    const at = list.findIndex(p => (p?.href ?? null) === this.last)
    return at > 0 ? [list[at], ...list.filter((_, i) => i !== at)] : list
  }

  async request(method, path, body, { timeoutMs = 60_000, signal, raw = false, auth = true } = {}) {
    let failure
    for (const way of await this.ways()) {
      try {
        const reply = await this.once(way, method, path, body, { timeoutMs, signal, raw, auth })
        this.last = way?.href ?? null
        return reply
      } catch (error) {
        if (error instanceof HttpError || signal?.aborted) throw error
        failure = error
      }
    }
    throw failure
  }

  post(path, body, options) { return this.request('POST', path, body, options) }
  get(path, options) { return this.request('GET', path, undefined, { raw: true, auth: false, ...options }) }

  async once(way, method, path, body, { timeoutMs, signal, raw, auth }) {
    const secure = this.base.protocol === 'https:', port = Number(this.base.port) || (secure ? 443 : 80), host = this.base.hostname.replace(/^\[|\]$/g, '')
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    let socket = null
    if (way) socket = await tunnel(way, host, port, Math.min(timeoutMs, 15_000))
    return new Promise((done, fail) => {
      const request = (secure ? https : http).request({
        host, port, method, path: this.base.pathname.replace(/\/+$/, '') + path,
        headers: { accept: 'application/json', 'user-agent': 'dsh-computer', ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...(auth && this.key() ? { authorization: `Bearer ${this.key()}` } : {}) },
        ...(socket ? { agent: false, createConnection: () => tls.connect({ socket, servername: host }) } : {}),
        signal,
      }, response => {
        const parts = []; let size = 0
        response.on('data', part => { size += part.length; if (size > MAX_REPLY) request.destroy(new Error('回复太大')); else parts.push(part) })
        response.on('error', fail)
        response.on('end', () => {
          clearTimeout(timer)
          const bytes = Buffer.concat(parts)
          if (raw) return response.statusCode === 200 ? done(bytes) : fail(new HttpError(response.statusCode, bytes.toString('utf8').slice(0, 300)))
          let value
          try { value = JSON.parse(bytes.toString('utf8')) } catch { return fail(new HttpError(response.statusCode, '总台没有正常回应')) }
          if (response.statusCode !== 200) return fail(new HttpError(response.statusCode, String(value?.error ?? '请求没有成功').slice(0, 300)))
          done(value)
        })
      })
      const timer = setTimeout(() => request.destroy(new Error('请求超时')), timeoutMs)
      request.once('error', error => { clearTimeout(timer); fail(error) })
      request.end(payload ?? undefined)
    })
  }
}
