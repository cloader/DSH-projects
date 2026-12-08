/** OAuth refresh-token lifecycle for cloud mail connectors. Refreshed credentials are written back privately. */
import { problem } from './connector-adapters.js'

const TOKEN_URLS = {
  gmail: 'https://oauth2.googleapis.com/token',
  'qq-mail': 'https://wx.mail.qq.com/oauth/token',
}

export function validCredential(raw, accountId) {
  return Boolean(raw && raw.accountId === accountId && (
    typeof raw.token === 'string' && /^[\x21-\x7e]{16,8192}$/.test(raw.token)
    || typeof raw.refreshToken === 'string' && /^[\x21-\x7e]{10,8192}$/.test(raw.refreshToken) && typeof raw.clientId === 'string' && raw.clientId.length > 0
  ))
}

export async function accessTokenFor(config, { credential, fetch: fetcher = fetch, now = Date.now, write, signal } = {}) {
  if (typeof credential.token === 'string' && Number(credential.expiresAt ?? Infinity) > now() + 60_000) return credential.token
  if (!credential.refreshToken) {
    if (typeof credential.token === 'string') return credential.token
    throw problem('AUTHENTICATION_REQUIRED', '来源凭据不可用')
  }
  const url = TOKEN_URLS[config.provider]
  if (!url) return credential.token
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: credential.refreshToken, client_id: credential.clientId })
  if (credential.clientSecret) body.set('client_secret', credential.clientSecret)
  let response, data
  try {
    response = await fetcher(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString(), redirect: 'error', signal })
    data = await response.json().catch(() => ({}))
  } catch (error) {
    if (error?.code === 'AUTHENTICATION_REQUIRED') throw error
    if (signal?.aborted) throw error
    throw problem('PROVIDER_HTTP', '邮箱令牌续期网络失败，等待重试')
  }
  if (data?.error === 'invalid_grant' || data?.LogicRet === -21653 || response.headers?.get?.('logicret') === '-21653' || response.status === 401) {
    throw problem('AUTHENTICATION_REQUIRED', '邮箱授权已失效，请重新授权')
  }
  if (!response.ok || typeof data?.access_token !== 'string') throw problem('PROVIDER_HTTP', '邮箱令牌续期未完成，等待重试')
  const next = {
    ...credential,
    token: data.access_token,
    expiresAt: now() + Math.max(60, Number(data.expires_in) || 3600) * 1000,
    ...(typeof data.refresh_token === 'string' && data.refresh_token ? { refreshToken: data.refresh_token } : {}),
  }
  write(next)
  return next.token
}
