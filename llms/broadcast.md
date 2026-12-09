# @factoria-js/broadcast

- **Version**: `1.1.0`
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

## Presence

Presence tracks who is on a `presence:<name>` channel across every instance. Each connection joins with an id and optional details; the others get `joining` when a member first appears and `leaving` when its last connection goes.

```ts
import { broadcast, databaseBroadcast } from '@factoria-js/broadcast'

export const plugins = [
  broadcast({
    driver: ({ make }) => databaseBroadcast({ database: () => make('db') }),
    presence: { heartbeatMs: 15_000, staleMs: 45_000 },
  }),
]
```

```ts
import type { Broadcaster } from '@factoria-js/broadcast'

export async function enterRoom(broadcaster: Broadcaster, userId: string, name: string) {
  const lease = await broadcaster.presence.join('room', { id: userId, info: { name } })
  const members = await broadcaster.presence.here('room')
  return { members, leave: () => lease.leave() }
}
```

Each connection's row is refreshed every `heartbeatMs` (default 15 s) by the instance that holds it. A row not refreshed within `staleMs` (default 45 s) counts as left, and the next heartbeat or join on any instance removes it and announces `leaving`. Presence rows live in the `factoria_presence` table. Calling `join` or `here` without `presence` configured fails with `FCT_E116`. Client-side whisper events are not supported.

## Public entry point

`packages/broadcast/src/index.ts`

```ts
/** Public API of `@factoria-js/broadcast`. */
export { broadcast, createBroadcaster, databaseBroadcast, memoryBroadcast } from './broadcast.ts'
export type { BroadcastConfig, BroadcastDriver, BroadcastListener, BroadcastMessage, Broadcaster, BroadcasterOptions, DatabaseBroadcastOptions } from './broadcast.ts'
export type { PresenceLease, PresenceMember, PresenceOptions } from './presence.ts'
```
