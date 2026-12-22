const DEFAULT_ABORT_MESSAGE = 'The operation was aborted'

/** Create the stable cancellation shape used across transport and tool loops. */
export function createAbortError(reason) {
  if (reason?.name === 'AbortError') return reason
  const message = reason instanceof Error && typeof reason.message === 'string' && reason.message.length > 0
    ? reason.message
    : DEFAULT_ABORT_MESSAGE
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

/** Return an AbortError when an operation or its signal represents cancellation. */
export function normalizeAbortError(error, signal) {
  if (error?.name === 'AbortError') return error
  if (signal?.aborted) return createAbortError(signal.reason ?? error)
  return null
}

/** Throw a normalized AbortError even when AbortController.abort used a custom reason. */
export function throwIfSignalAborted(signal) {
  if (signal?.aborted) throw createAbortError(signal.reason)
}

/** Sleep without leaving an uninterruptible retry timer behind. */
export function abortableDelay(ms, signal) {
  throwIfSignalAborted(signal)
  const delay = Number.isFinite(ms) ? Math.max(0, ms) : 0
  if (!signal) return new Promise(resolve => setTimeout(resolve, delay))

  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      clearTimeout(timer)
      callback(value)
    }
    const onAbort = () => finish(reject, createAbortError(signal.reason))
    const timer = setTimeout(() => finish(resolve), delay)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

/**
 * Read one Web Streams chunk while making cancellation independent of whether
 * the mocked or provider stream itself observes the fetch signal.
 */
export function readStreamChunk(reader, signal) {
  if (signal?.aborted) {
    const error = createAbortError(signal.reason)
    try {
      Promise.resolve(reader.cancel(error)).catch(() => {})
    } catch {
      // The stable AbortError wins even if a custom reader refuses cancellation.
    }
    throw error
  }
  if (!signal) return reader.read()

  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      callback(value)
    }
    const onAbort = () => {
      const error = createAbortError(signal.reason)
      try {
        Promise.resolve(reader.cancel(error)).catch(() => {})
      } catch {
        // The abort still wins if a custom reader refuses cancellation.
      }
      finish(reject, error)
    }

    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }

    Promise.resolve(reader.read()).then(
      value => finish(resolve, value),
      error => finish(reject, normalizeAbortError(error, signal) ?? error),
    )
  })
}

/** Await any asynchronous phase while turning signal cancellation into AbortError. */
export function abortableOperation(operation, signal, onAbort) {
  throwIfSignalAborted(signal)
  const promise = Promise.resolve(operation)
  if (!signal) return promise

  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', handleAbort)
      callback(value)
    }
    const handleAbort = () => {
      const error = createAbortError(signal.reason)
      try {
        Promise.resolve(onAbort?.(error)).catch(() => {})
      } catch {
        // Cancellation cleanup must never replace the stable AbortError.
      }
      finish(reject, error)
    }

    signal.addEventListener('abort', handleAbort, { once: true })
    if (signal.aborted) {
      handleAbort()
      return
    }
    promise.then(
      value => finish(resolve, value),
      error => finish(reject, normalizeAbortError(error, signal) ?? error),
    )
  })
}
