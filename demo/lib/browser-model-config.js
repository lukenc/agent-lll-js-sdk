(function (root) {
  'use strict'

  var OPENAI_PROTOCOL = 'openai-chat-completions'
  var ANTHROPIC_PROTOCOL = 'anthropic-messages'
  var OPENAI_RESPONSES_PROTOCOL = 'openai-responses'
  var DEFAULT_ANTHROPIC_VERSION = '2026-10-21'
  var DEFAULT_ANTHROPIC_MAX_TOKENS = 4096
  var CORS_GUIDANCE = '浏览器直连可能被 Anthropic 的组织、workspace 或 CORS 策略拒绝；当前凭据未必无效。请改用顶部的「服务端 Agent」，让后端持有 API Key 后再试。'

  function stringValue(value) {
    return value == null ? '' : String(value).trim()
  }

  function positiveInteger(value, label) {
    var raw = stringValue(value)
    if (!raw) return undefined
    var parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new TypeError(label + ' 必须是正整数')
    }
    return parsed
  }

  function normalizeBeta(value) {
    var seen = Object.create(null)
    return stringValue(value).split(',').map(function (entry) { return entry.trim() }).filter(function (entry) {
      if (!entry || seen[entry]) return false
      seen[entry] = true
      return true
    })
  }

  function normalizeThinking(form, maxOutputTokens) {
    var type = stringValue(form.anthropicThinking)
    if (!type || type === 'omit') return undefined
    if (['adaptive', 'between_tools', 'disabled'].indexOf(type) !== -1) return { type: type }
    if (type !== 'enabled') throw new TypeError('不支持的 Anthropic thinking 类型')

    var budget = positiveInteger(form.anthropicThinkingBudget, 'Thinking budget') || 1024
    var effectiveMax = maxOutputTokens || DEFAULT_ANTHROPIC_MAX_TOKENS
    if (budget < 1024 || budget >= effectiveMax) {
      throw new TypeError('Thinking budget 必须至少为 1024，且小于输出上限 ' + effectiveMax)
    }
    return { type: 'enabled', budget_tokens: budget }
  }

  function assertSecretNotInUrl(url, secrets) {
    var endpoint = stringValue(url)
    if (!endpoint) return
    var decodedEndpoint = endpoint
    try { decodedEndpoint = decodeURIComponent(endpoint) } catch (_) {}
    for (var i = 0; i < secrets.length; i++) {
      var secret = stringValue(secrets[i])
      if (!secret) continue
      var encodedSecret = encodeURIComponent(secret)
      if (
        endpoint.indexOf(secret) !== -1
        || decodedEndpoint.indexOf(secret) !== -1
        || (encodedSecret !== secret && endpoint.indexOf(encodedSecret) !== -1)
      ) {
        throw new TypeError('API Key 不能放在 API URL 中')
      }
    }
  }

  function buildAgentModelOptions(form) {
    form = form || {}
    var provider = stringValue(form.provider)
    var protocol = stringValue(form.protocol) || OPENAI_PROTOCOL
    var apiKey = stringValue(form.apiKey)
    var simpleApiKey = stringValue(form.simpleApiKey)
    var url = stringValue(form.apiUrl)
    var maxOutputTokens = positiveInteger(form.maxOutputTokens, '输出上限')
    assertSecretNotInUrl(url, [apiKey, simpleApiKey])

    var result = {
      provider: provider,
      protocol: protocol,
      apiKey: apiKey,
      model: stringValue(form.model),
      vision: form.enableVision === true,
    }
    if (url) result.url = url
    if (stringValue(form.reasoningEffort)) result.reasoningEffort = stringValue(form.reasoningEffort)
    if (maxOutputTokens !== undefined) result.context = { maxOutputTokens: maxOutputTokens }

    if (protocol === ANTHROPIC_PROTOCOL) {
      var version = stringValue(form.anthropicVersion)
      var beta = normalizeBeta(form.anthropicBeta)
      var thinking = normalizeThinking(form, maxOutputTokens)
      if (version) result.anthropicVersion = version
      if (beta.length) result.anthropicBeta = beta
      if (thinking) result.anthropicThinking = thinking
    }
    if (protocol === OPENAI_RESPONSES_PROTOCOL) {
      var storeRaw = stringValue(form.openaiResponsesStore).toLowerCase()
      if (storeRaw === 'true' || storeRaw === 'false') {
        result.openaiResponsesStore = storeRaw === 'true'
      } else if (storeRaw && storeRaw !== 'omit' && storeRaw !== 'default') {
        throw new TypeError('不支持的 Responses store 选项')
      }
      var include = normalizeBeta(form.openaiResponsesInclude)
      if (include.length) result.openaiResponsesInclude = include
      var summary = stringValue(form.openaiResponsesReasoningSummary)
      if (summary && summary !== 'omit' && summary !== 'off') {
        if (['auto', 'concise', 'detailed'].indexOf(summary) === -1) {
          throw new TypeError('不支持的 Responses reasoning summary 选项')
        }
        result.openaiResponsesReasoningSummary = summary
      }
    }
    return result
  }

  function saveSessionOnlySettings(form, options) {
    options = options || {}
    var plain = {}
    var secrets = {}
    var textFields = options.textFields || []
    var switchFields = options.switchFields || []
    var secretFields = options.secretFields || []
    var secretSet = Object.create(null)
    for (var i = 0; i < secretFields.length; i++) secretSet[secretFields[i]] = true
    for (var j = 0; j < textFields.length; j++) {
      if (!secretSet[textFields[j]]) plain[textFields[j]] = form[textFields[j]]
    }
    for (var k = 0; k < switchFields.length; k++) {
      if (!secretSet[switchFields[k]]) plain[switchFields[k]] = form[switchFields[k]]
    }
    for (var m = 0; m < secretFields.length; m++) secrets[secretFields[m]] = form[secretFields[m]]
    options.localStorage.setItem(options.settingsKey, JSON.stringify(plain))
    options.sessionStorage.setItem(options.secretsKey, JSON.stringify(secrets))
    return { plain: plain, secrets: secrets }
  }

  function loadSessionOnlySettings(defaults, options) {
    options = options || {}
    var result = Object.assign({}, defaults || {})
    var allowedSecrets = options.secretFields || []
    var secretSet = Object.create(null)
    for (var i = 0; i < allowedSecrets.length; i++) secretSet[allowedSecrets[i]] = true
    try {
      var plain = JSON.parse(options.localStorage.getItem(options.settingsKey) || '{}')
      var allowedPlain = options.plainFields || Object.keys(plain)
      for (var j = 0; j < allowedPlain.length; j++) {
        if (!secretSet[allowedPlain[j]] && Object.prototype.hasOwnProperty.call(plain, allowedPlain[j])) {
          result[allowedPlain[j]] = plain[allowedPlain[j]]
        }
      }
    } catch (_) {}
    try {
      var secrets = JSON.parse(options.sessionStorage.getItem(options.secretsKey) || '{}')
      for (var k = 0; k < allowedSecrets.length; k++) {
        if (Object.prototype.hasOwnProperty.call(secrets, allowedSecrets[k])) result[allowedSecrets[k]] = secrets[allowedSecrets[k]]
      }
    } catch (_) {}
    return result
  }

  function publicSettings(form, secretFields) {
    var result = Object.assign({}, form || {})
    for (var i = 0; i < (secretFields || []).length; i++) delete result[secretFields[i]]
    return result
  }

  function likelyAnthropicBrowserRefusal(error, protocol) {
    if (protocol !== ANTHROPIC_PROTOCOL || !error) return false
    if (error.code === 'browser_cors_blocked') return true
    var type = stringValue(error.type).toLowerCase()
    var status = Number(error.status)
    var name = stringValue(error.name).toLowerCase()
    var message = stringValue(error.message).toLowerCase()
    var policyHint = /(cors|origin|direct browser|browser access|organization|organisation|workspace)/.test(message)
    var networkHint = name === 'typeerror' && /(fetch|network|cors|load failed)/.test(message)
    return (status === 401 && type === 'authentication_error' && policyHint) || networkHint
  }

  function scrubPublicMessage(value, secrets) {
    var text = stringValue(value) || '未知错误'
    for (var i = 0; i < (secrets || []).length; i++) {
      var secret = stringValue(secrets[i])
      if (secret) text = text.split(secret).join('[REDACTED]')
    }
    text = text
      .replace(/data:[^\s"']+/gi, '[REDACTED_DATA_URL]')
      .replace(/(x-api-key|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1: [REDACTED]')
    return text.slice(0, 320)
  }

  function safeRequestError(error, options) {
    options = options || {}
    if (likelyAnthropicBrowserRefusal(error, options.protocol)) return CORS_GUIDANCE
    return '请求失败：' + scrubPublicMessage(error && error.message, options.secrets)
  }

  root.LllDemoBrowserModelConfig = Object.freeze({
    OPENAI_PROTOCOL: OPENAI_PROTOCOL,
    ANTHROPIC_PROTOCOL: ANTHROPIC_PROTOCOL,
    OPENAI_RESPONSES_PROTOCOL: OPENAI_RESPONSES_PROTOCOL,
    DEFAULT_ANTHROPIC_VERSION: DEFAULT_ANTHROPIC_VERSION,
    DEFAULT_ANTHROPIC_MAX_TOKENS: DEFAULT_ANTHROPIC_MAX_TOKENS,
    CORS_GUIDANCE: CORS_GUIDANCE,
    buildAgentModelOptions: buildAgentModelOptions,
    saveSessionOnlySettings: saveSessionOnlySettings,
    loadSessionOnlySettings: loadSessionOnlySettings,
    publicSettings: publicSettings,
    likelyAnthropicBrowserRefusal: likelyAnthropicBrowserRefusal,
    safeRequestError: safeRequestError,
  })
})(typeof globalThis !== 'undefined' ? globalThis : this)
