/**
 * 开箱即用的 OAuth provider:实现 `auth()` 依赖的 provider 契约,状态落在
 * 一个可替换的键值存储里(默认内存;宿主可换成 localStorage / 文件 / KV,
 * get/set/delete 同步异步皆可)。
 */

import { randomToken } from './pkce.js'
import { assertMCPAuthStorage, createMemoryAuthStorage } from './storage.js'

export { createMemoryAuthStorage }

const GRANT_TYPES = new Set(['authorization_code', 'client_credentials'])
const INVALIDATION_SCOPES = new Set(['all', 'client', 'tokens', 'verifier', 'discovery'])

function assertStorage(storage) {
  try {
    assertMCPAuthStorage(storage, 'createOAuthProvider: storage')
  } catch (err) {
    throw new TypeError(err.message)
  }
}

function optionalString(value, name) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'string') return value
  if (value instanceof URL) return value.href
  throw new TypeError(`createOAuthProvider: ${name} must be a string`)
}

/**
 * @param {{
 *   redirectUrl?: string | URL,
 *   clientName?: string,
 *   clientUri?: string,
 *   scope?: string,
 *   clientId?: string,
 *   clientSecret?: string,
 *   clientMetadataUrl?: string,
 *   grantType?: 'authorization_code' | 'client_credentials',
 *   tokenEndpointAuthMethod?: string,
 *   storage?: { get: Function, set: Function, delete: Function },
 *   storageKey?: string,
 *   onAuthorizationUrl?: (url: string) => void | Promise<void>,
 * }} [options]
 */
export function createOAuthProvider(options = {}) {
  const o = options && typeof options === 'object' ? options : {}
  const grantType = o.grantType ?? 'authorization_code'
  if (!GRANT_TYPES.has(grantType)) {
    throw new TypeError('createOAuthProvider: grantType must be "authorization_code" or "client_credentials"')
  }
  const redirectUrl = optionalString(o.redirectUrl, 'redirectUrl')
  const clientName = optionalString(o.clientName, 'clientName') ?? 'lll-web-agent'
  const clientUri = optionalString(o.clientUri, 'clientUri')
  const scope = optionalString(o.scope, 'scope')
  const clientId = optionalString(o.clientId, 'clientId')
  const clientSecret = optionalString(o.clientSecret, 'clientSecret')
  const clientMetadataUrl = optionalString(o.clientMetadataUrl, 'clientMetadataUrl')
  const tokenEndpointAuthMethod = optionalString(o.tokenEndpointAuthMethod, 'tokenEndpointAuthMethod')
  if (clientSecret && !clientId) {
    throw new TypeError('createOAuthProvider: clientSecret requires clientId')
  }
  if (o.onAuthorizationUrl !== undefined && typeof o.onAuthorizationUrl !== 'function') {
    throw new TypeError('createOAuthProvider: onAuthorizationUrl must be a function')
  }
  const storage = o.storage ?? createMemoryAuthStorage()
  assertStorage(storage)
  const namespace = optionalString(o.storageKey, 'storageKey') ?? 'default'
  const key = (name) => `${namespace}:${name}`
  const onAuthorizationUrl = o.onAuthorizationUrl

  const clientMetadata = {
    client_name: clientName,
    redirect_uris: redirectUrl ? [redirectUrl] : [],
    grant_types: grantType === 'client_credentials'
      ? ['client_credentials']
      : ['authorization_code', 'refresh_token'],
    response_types: grantType === 'client_credentials' ? [] : ['code'],
    token_endpoint_auth_method: tokenEndpointAuthMethod ?? (clientSecret ? 'client_secret_basic' : 'none'),
  }
  if (clientUri) clientMetadata.client_uri = clientUri
  if (scope) clientMetadata.scope = scope

  let lastAuthorizationUrl

  const read = async (name) => {
    const v = await storage.get(key(name))
    return v === null ? undefined : v
  }
  const write = async (name, value) => { await storage.set(key(name), value) }
  const remove = async (name) => { await storage.delete(key(name)) }

  return {
    redirectUrl,
    clientMetadata,
    clientMetadataUrl,
    grantType,
    scope,

    get lastAuthorizationUrl() {
      return lastAuthorizationUrl
    },

    async state() {
      return randomToken()
    },

    async clientInformation() {
      if (clientId) {
        const info = { client_id: clientId }
        if (clientSecret) info.client_secret = clientSecret
        if (tokenEndpointAuthMethod) info.token_endpoint_auth_method = tokenEndpointAuthMethod
        return info
      }
      return read('client')
    },
    async saveClientInformation(info) {
      await write('client', info)
    },

    async tokens() {
      return read('tokens')
    },
    async saveTokens(tokens) {
      await write('tokens', tokens)
    },

    async codeVerifier() {
      return read('verifier')
    },
    async saveCodeVerifier(verifier) {
      await write('verifier', verifier)
    },

    async saveState(state) {
      await write('state', state)
    },
    async expectedState() {
      return read('state')
    },

    async redirectToAuthorization(url) {
      lastAuthorizationUrl = String(url)
      if (onAuthorizationUrl) await onAuthorizationUrl(lastAuthorizationUrl)
    },

    async discoveryState() {
      return read('discovery')
    },
    async saveDiscoveryState(state) {
      await write('discovery', state)
    },

    /**
     * @param {'all' | 'client' | 'tokens' | 'verifier' | 'discovery'} [scope='all']
     *   'verifier' 同时清 state:两者都只属于一次未完成的授权尝试。
     */
    async invalidateCredentials(scope = 'all') {
      if (!INVALIDATION_SCOPES.has(scope)) {
        throw new TypeError(`invalidateCredentials: unknown scope "${String(scope)}"`)
      }
      if (scope === 'all' || scope === 'client') await remove('client')
      if (scope === 'all' || scope === 'tokens') await remove('tokens')
      if (scope === 'all' || scope === 'verifier') {
        await remove('verifier')
        await remove('state')
      }
      if (scope === 'all' || scope === 'discovery') await remove('discovery')
      if (scope === 'all') lastAuthorizationUrl = undefined
    },
  }
}
