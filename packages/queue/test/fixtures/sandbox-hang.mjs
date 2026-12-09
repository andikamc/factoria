// Hangs for real: an open timer keeps the worker's event loop alive, so the worker is not simply exiting with a pending
// promise. The timeout must terminate it. The timer is long enough that the timeout always fires first.
export default function run() {
  return new Promise(() => {
    setInterval(() => {}, 1000)
  })
}
