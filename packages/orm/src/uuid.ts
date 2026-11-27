import { randomBytes } from 'node:crypto'

let lastMs = 0
let counter = 0

/**
 * A monotonic UUIDv7 (RFC 9562 §6.2, method 1: a 12-bit counter in `rand_a`). Keys made in one
 * process always sort in creation order, even within one millisecond; `node:crypto`'s
 * `randomUUIDv7()` does not guarantee that (about half of same-millisecond pairs are out of order,
 * tested), which breaks "UUIDv7 sorts by creation time" (#31).
 */
export function uuidv7(): string {
  let ms = Date.now()
  if (ms > lastMs) {
    lastMs = ms
    // Start each millisecond at a random point in the lower half, leaving room to count up.
    counter = randomBytes(2).readUInt16BE(0) & 0x7ff
  } else {
    ms = lastMs
    counter++
    if (counter > 0xfff) {
      // 4096 ids in one millisecond: borrow the next one (the clock catches up).
      lastMs = ms = lastMs + 1
      counter = 0
    }
  }
  const bytes = randomBytes(16)
  bytes.writeUIntBE(ms, 0, 6)
  bytes[6] = 0x70 | (counter >> 8)
  bytes[7] = counter & 0xff
  bytes[8] = 0x80 | (bytes[8]! & 0x3f)
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
