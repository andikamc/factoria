# @factoria-js/broadcast

- **Version**: `1.0.2`
- **Directory**: `packages/broadcast`
- **Description**: Factoria broadcast: relays SSE and WebSocket messages between instances through a database driver

## README

# @factoria-js/broadcast

Relays messages between app instances, so a WebSocket or SSE client on one server receives what another server publishes. The `database` driver needs no extra infrastructure: every instance polls one table.

## Use it

```ts
import { createApp } from '@factoria-js/core'
import { database, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { broadcast, databaseBroadcast } from '@factoria-js/broadcast'

export const app = createApp({
  name: 'chat',
  plugins: [
    http(),
    database({ default: 'main', connections: { main: sqlite({ file: 'storage/app.db' }) } }),
    broadcast({ driver: ({ make }) => databaseBroadcast({ database: () => make('db') }) }),
  ],
})
```

The `broadcast` binding then offers:

| Method | Does |
|---|---|
| `publish(channel, event, payload)` | Sends to every instance |
| `subscribe(channel, listener)` | Listens on this instance; returns an unsubscribe function |
| `toSse(channel, { lastEventId, signal })` | An async iterable for `sse()` that replays after `Last-Event-ID`, then streams |
| `join(channel, socket)` / `leave(channel, socket)` | Fan-out to WebSocket connections as `{ event, payload }` JSON |

## Drivers

| Driver | Use it for |
|---|---|
| `databaseBroadcast({ database, pollMs = 250, retentionMs = 600000 })` | Several instances. Table `factoria_broadcast`; each instance starts at the current highest id and prunes old rows |
| `memoryBroadcast()` | One instance, and tests |

Delivery is at most once per instance and ordered by id. A client that reconnects with `Last-Event-ID` gets what it missed within the retention window.

## Public entry point

`packages/broadcast/src/index.ts`

```ts
/** Public API of `@factoria-js/broadcast`. */
export { broadcast, createBroadcaster, databaseBroadcast, memoryBroadcast } from './broadcast.ts'
export type { BroadcastDriver, BroadcastListener, BroadcastMessage, Broadcaster, DatabaseBroadcastOptions } from './broadcast.ts'
```
