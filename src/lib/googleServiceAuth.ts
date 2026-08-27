// src/lib/googleServiceAuth.ts
// Tự ký JWT bằng service-account private key (Web Crypto) và đổi lấy access token
// Google OAuth2 — dùng để gọi trực tiếp Google Sheets API, không qua backend.
import credential from '../credentials/crawl-data-492104-77462d1d0c20.json'

interface TokenCache {
  accessToken: string
  expiresAt: number // epoch seconds
}

const cacheByScope = new Map<string, TokenCache>()

function base64url(bytes: ArrayBuffer | string): string {
  const bin = typeof bytes === 'string'
    ? bytes
    : String.fromCharCode(...new Uint8Array(bytes))
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const b64 = pem
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\s/g, '')
  const raw = atob(b64)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return crypto.subtle.importKey(
    'pkcs8',
    bytes.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )
}

async function signJwt(scopes: string[]): Promise<string> {
  const iat = Math.floor(Date.now() / 1000)
  const exp = iat + 3600
  const header = { alg: 'RS256', typ: 'JWT' }
  const claims = {
    iss: credential.client_email,
    scope: scopes.join(' '),
    aud: credential.token_uri,
    iat,
    exp,
  }
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`
  const key = await importPrivateKey(credential.private_key)
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(signingInput),
  )
  return `${signingInput}.${base64url(signature)}`
}

/** Lấy access token (cache theo bộ scope, tới khi gần hết hạn thì tự refresh). */
export async function getAccessToken(scopes: string[]): Promise<string> {
  const scopeKey = [...scopes].sort().join(' ')
  const now = Math.floor(Date.now() / 1000)
  const cached = cacheByScope.get(scopeKey)
  if (cached && cached.expiresAt - 60 > now) return cached.accessToken

  const jwt = await signJwt(scopes)
  const res = await fetch(credential.token_uri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Google token exchange failed: HTTP ${res.status} — ${body.slice(0, 200)}`)
  }
  const data = await res.json() as { access_token: string; expires_in: number }
  const entry: TokenCache = { accessToken: data.access_token, expiresAt: now + data.expires_in }
  cacheByScope.set(scopeKey, entry)
  return entry.accessToken
}
