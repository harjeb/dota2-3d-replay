/**
 * FIFO gate that caps how many replay tasks run at once.
 *
 * A server that proxies replay downloads is doing very little work per request, so the limit
 * is not about CPU: it bounds open sockets, upstream connections and memory. Beyond `max`
 * callers wait in a queue; once the queue is full the server answers 503 instead of stacking
 * unbounded work.
 */
export const DEFAULT_MAX_CONCURRENT = 20;
export const DEFAULT_QUEUE_LIMIT = 40;

export function createTaskGate({
  max = DEFAULT_MAX_CONCURRENT,
  queueLimit = DEFAULT_QUEUE_LIMIT,
  queueTimeoutMs = 60_000,
  label = 'replay',
} = {}) {
  let running = 0;
  /** @type {Array<{resolve: Function, reject: Function, timer: NodeJS.Timeout}>} */
  const waiters = [];

  function snapshot() {
    return { running, queued: waiters.length, max, queueLimit, label };
  }

  function release() {
    const next = waiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve(release);
      return;
    }
    running--;
  }

  /**
   * Resolves with the function that releases the slot. Rejects with `code: 'server_busy'`
   * when the queue is full, or `'queue_timeout'` when waiting took too long.
   */
  function acquire() {
    if (running < max) {
      running++;
      return Promise.resolve(release);
    }
    if (waiters.length >= queueLimit) {
      return Promise.reject(Object.assign(new Error('too many replays in flight'), { code: 'server_busy' }));
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(Object.assign(new Error('waited too long for a replay slot'), { code: 'queue_timeout' }));
      }, queueTimeoutMs);
      waiters.push(waiter);
    });
  }

  return { acquire, release, snapshot };
}
