/**
 * MCP OAuth 客户端(协议修订 2025-11-25)的公开出口。
 *
 * 构件(startAuthorization、exchangeAuthorization 等)与 URL 列表构造器留在
 * 各自模块里,按需从 `./oauth.js` / `./discovery.js` 直接引入。
 */

export {
  auth,
  parseAuthorizationCallback,
  tokensExpiringSoon,
} from './oauth.js'
export { createOAuthProvider, createMemoryAuthStorage } from './provider.js'
export { parseWWWAuthenticate } from './www-authenticate.js'
export { OAuthError } from './errors.js'
export {
  discoverProtectedResourceMetadata,
  discoverAuthorizationServerMetadata,
  resourceUrlFromServerUrl,
} from './discovery.js'
