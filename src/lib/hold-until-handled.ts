/**
 * Lets a route handler run, and settles once the handler has finished: when
 * the handler (or Medusa's error handler, after it threw) ends the response.
 * No Medusa import.
 *
 * A client that goes away does not stop an Express handler: Medusa's
 * workflow goes on and writes. So the end is detected by wrapping
 * `res.end`, which every answer goes through (`res.json` and `res.send`
 * call it) and which is called even on a closed socket, never by the
 * response's `close` (the client left) or `finish` (the bytes were flushed,
 * which never happens on a closed socket). The handler awaits its workflow
 * before answering, so its writes are committed when `res.end` is called.
 *
 * `maxHoldMs` caps the wait for a handler that never answers, so that a
 * database transaction is not held for ever: `onCap` is called (log it
 * loudly), and the hold settles `capped` while the handler may still run.
 */

export interface EndableResponse {
  end: (...args: any[]) => unknown
}

export function holdUntilHandled(
  res: EndableResponse,
  next: () => void,
  options: { maxHoldMs: number, onCap: () => void },
): Promise<'ended' | 'capped'> {
  return new Promise((resolve) => {
    const end = res.end
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const settle = (how: 'ended' | 'capped') => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      resolve(how)
    }
    res.end = function (this: unknown, ...args: unknown[]) {
      try {
        return end.apply(this, args)
      }
      finally {
        settle('ended')
      }
    }
    timer = setTimeout(() => {
      if (settled)
        return
      options.onCap()
      settle('capped')
    }, options.maxHoldMs)
    try {
      next()
    }
    catch (error) {
      settle('ended')
      throw error
    }
  })
}
