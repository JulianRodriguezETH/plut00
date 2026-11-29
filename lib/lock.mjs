/**
 * One duel per browser: the tab that is duelling holds a lock, released by itself if that tab closes or crashes.
 * Resolves to a function that releases the lock, or to null when another tab has it.
 */
export function takeDuelLock() {
  const locks = globalThis.navigator?.locks;
  if (!locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    locks.request('plut00.duel', { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(null); return undefined; }
      return new Promise((release) => resolve(release));
    }).catch(() => resolve(() => {}));
  });
}
