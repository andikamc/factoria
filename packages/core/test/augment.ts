// Type augmentation shared by the tests, the same way an app or plugin augments core.
// Target the public entry (what `@factoria-js/core` resolves to), never `contracts.ts` directly:
// tsc 7.0.2 drops other packages' `Hooks` augmentations from `HookName` when the same
// interface is also augmented through the internal path.
declare module '../src/index.ts' {
  interface Config {
    app: { name: string; debug: boolean }
    database: { default: string; pool: { max: number } }
  }
  interface Events {
    'user:created': { id: string }
    'user:deleted': { id: string }
  }
  interface Hooks {
    'audit:recorded': [entry: { action: string }]
  }
}

export {}
