// Task modules for concurrently(): each export is one task. They run on worker threads, so they stay self-contained.

/** Doubles a number after a short delay, so the results come back out of order unless they are sorted by index. */
export async function double(value: number): Promise<number> {
  await new Promise((resolve) => setTimeout(resolve, value % 2 === 0 ? 30 : 5))
  return value * 2
}

/** Records how many tasks run at once, using a shared counter in a SharedArrayBuffer. */
export async function track(shared: Int32Array): Promise<number> {
  const now = Atomics.add(shared, 0, 1) + 1
  // Record the highest concurrency seen so far: a compare-and-swap loop, since Atomics has no max.
  for (let seen = Atomics.load(shared, 1); now > seen; seen = Atomics.load(shared, 1)) {
    if (Atomics.compareExchange(shared, 1, seen, now) === seen) break
  }
  await new Promise((resolve) => setTimeout(resolve, 60))
  Atomics.sub(shared, 0, 1)
  return now
}

/** Throws on the given value, so one task fails. */
export function failOn(value: number, bad: number): number {
  if (value === bad) throw new Error(`task ${value} is bad`)
  return value
}

/** Never finishes, so only a timeout can end it. */
export function hang(): Promise<never> {
  return new Promise<never>(() => undefined)
}

/** Reports the id of the worker thread it runs on, so a test can tell a reused worker from a new one. */
export async function threadId(): Promise<number> {
  const workers = await import('node:worker_threads')
  return workers.threadId
}

/** Ends its worker thread without answering, as a crash does. */
export function crash(): never {
  process.exit(3)
}
