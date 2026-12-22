/**
 * An in-process queue per key, in front of the Locking Module: within one
 * process, callers for the same key wait here, in memory, in arrival order,
 * each for its own bounded time, and only the one at the head goes on to ask
 * the Locking Module. A caller that gives up here holds nothing: no database
 * connection, no place in the database's queue. So a process has at most one
 * caller per key waiting on the database, whatever the burst (webhook
 * retries, Medusa's routes, the job). The Locking Module stays the guarantee
 * across processes. No Medusa import.
 */

interface Waiter {
  /** Hands the key to this waiter; absent for the holder. */
  grant?: () => void
}

export class KeyedGate {
  readonly #queues = new Map<string, Waiter[]>()

  /** How many callers hold or wait for `key` in this process. */
  size(key: string): number {
    return this.#queues.get(key)?.length ?? 0
  }

  /**
   * Takes every key, in the order given (always the same order for the same
   * keys, so that two callers never wait on each other in a circle), within
   * `waitMs` in all. Answers the release function, or `undefined` when the
   * time ran out: then nothing is held and the caller is out of every queue.
   */
  async acquire(keys: readonly string[], waitMs: number): Promise<(() => void) | undefined> {
    const deadline = Date.now() + waitMs
    const held: string[] = []
    for (const key of [...new Set(keys)]) {
      if (!(await this.#acquireOne(key, deadline))) {
        for (const taken of held.reverse())
          this.#releaseOne(taken)
        return undefined
      }
      held.push(key)
    }
    let released = false
    return () => {
      if (released)
        return
      released = true
      for (const key of [...held].reverse())
        this.#releaseOne(key)
    }
  }

  /**
   * Runs `job` holding the keys, released when it settles, thrown or not.
   * `{ ran: false }` when the keys did not come within `waitMs`; `job` never
   * ran then.
   */
  async run<T>(keys: readonly string[], waitMs: number, job: () => Promise<T>): Promise<{ ran: true, value: T } | { ran: false }> {
    const release = await this.acquire(keys, waitMs)
    if (!release)
      return { ran: false }
    try {
      return { ran: true, value: await job() }
    }
    finally {
      release()
    }
  }

  #acquireOne(key: string, deadline: number): Promise<boolean> {
    const queue = this.#queues.get(key)
    if (!queue) {
      this.#queues.set(key, [{}])
      return Promise.resolve(true)
    }
    return new Promise<boolean>((resolve) => {
      const waiter: Waiter = {}
      const timer = setTimeout(() => {
        // Out of the queue: a later release never hands it the key.
        const index = queue.indexOf(waiter)
        if (index > 0)
          queue.splice(index, 1)
        resolve(false)
      }, Math.max(deadline - Date.now(), 0))
      waiter.grant = () => {
        clearTimeout(timer)
        resolve(true)
      }
      queue.push(waiter)
    })
  }

  #releaseOne(key: string): void {
    const queue = this.#queues.get(key)
    if (!queue)
      return
    queue.shift()
    const next = queue[0]
    if (!next) {
      this.#queues.delete(key)
      return
    }
    const grant = next.grant
    delete next.grant // The new holder.
    grant?.()
  }
}
