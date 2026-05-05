import { useInMemoryDb, resetDb } from '../src/db';

/**
 * Each test file calls freshDb() in beforeEach to get an isolated SQLite
 * in-memory database. We never touch the real on-disk DB during tests.
 */
export function freshDb() {
  resetDb();
  useInMemoryDb();
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Wait until predicate returns truthy or timeout. */
export async function waitFor<T>(
  fn: () => T | Promise<T>,
  opts: { timeoutMs?: number; intervalMs?: number } = {}
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const intervalMs = opts.intervalMs ?? 25;
  const start = Date.now();
  while (true) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await sleep(intervalMs);
  }
}
