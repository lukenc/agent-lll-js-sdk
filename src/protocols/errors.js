const ADAPTATION_ERROR_FIELDS = Object.freeze([
  'protocol',
  'code',
  'role',
  'contentType',
  'messageIndex',
  'toolCallId',
])

/**
 * Protocol adaptation failure with scalar-only diagnostic context.
 * Unknown fields and non-scalar values are ignored so raw options, messages,
 * headers, and provider payloads cannot become enumerable error properties.
 */
export class LlmProtocolAdaptationError extends Error {
  constructor(message = 'LLM protocol adaptation failed', fields = {}) {
    super(typeof message === 'string' ? message : 'LLM protocol adaptation failed')
    this.name = 'LlmProtocolAdaptationError'

    const source = fields !== null && typeof fields === 'object' ? fields : {}
    for (const field of ADAPTATION_ERROR_FIELDS) {
      const value = source[field]
      if (field === 'messageIndex') {
        if (Number.isSafeInteger(value) && value >= 0) this[field] = value
      } else if (typeof value === 'string') {
        this[field] = value
      }
    }
  }
}
