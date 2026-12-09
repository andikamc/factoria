import { writeFileSync } from '@factoria-js/support/fs'

// Writes the payload to the file named in it, so a test can read the side effect after the worker has finished.
export default async function run(payload, context) {
  writeFileSync(payload.out, JSON.stringify({ n: payload.n, attempt: context.attempt, queue: context.queue }))
  return { ok: true }
}
