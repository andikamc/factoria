/** Internal: wraps `emit` on one instance so tests can observe emissions without touching core. */
type EmitFn = (name: string, ...args: unknown[]) => Promise<void>

/**
 * Replaces `target.emit` with a wrapper that calls `around(call, name, args)`, where `call()` runs the
 * original. Returns an idempotent `stop` that puts the original back when this wrapper is still the
 * outermost one; otherwise the wrapper stays in place but passes straight through.
 */
export function wrapEmit(
  target: object,
  around: (call: () => Promise<void>, name: string, args: unknown[]) => Promise<void>,
): () => void {
  const holder = target as { emit?: EmitFn }
  const original = holder.emit as EmitFn
  const hadOwn = Object.hasOwn(target, 'emit')
  let active = true
  const wrapper: EmitFn = (name, ...args) => {
    const call = (): Promise<void> => original.call(target, name, ...args)
    return active ? around(call, name, args) : call()
  }
  holder.emit = wrapper
  return () => {
    if (!active) return
    active = false
    if (holder.emit !== wrapper) return
    if (hadOwn) holder.emit = original
    else delete holder.emit
  }
}
