/**
 * Public API of `@factoria-js/testing`: `createTestApp`, an in-process HTTP test client, fake time on
 * `node:test` mock timers, an events fake, hook recording, and test helpers. Importing it has no side effects.
 */
export type * from './contracts.ts'

export { createTestApp } from './app.ts'
export { createTestClient } from './client.ts'
export { captureLogs } from './logs.ts'
export { recordHooks } from './hooks.ts'
export { fakeEvents } from './events.ts'
export { fakeTime } from './time.ts'
export { tempDir } from './temp.ts'
export { expectGolden } from './golden.ts'
export type { GoldenOptions } from './golden.ts'
export { fakeHttpServer } from './http.ts'
export type { FakeHttpServer, RecordedRequest } from './http.ts'
export { assertSameResponse } from './response.ts'
export type { ResponseLike, SameResponseOptions } from './response.ts'
export { waitFor } from './wait.ts'
export type { WaitForOptions } from './wait.ts'
export { fakeDatabase, spyDatabase } from './database.ts'
export type { FakeDatabase, FakeDatabaseOptions, RecordedQuery, SpyDatabase } from './database.ts'
export { readStreamUntil } from './stream.ts'
export type { ReadStreamOptions } from './stream.ts'
export { runIsolated } from './isolated.ts'
export type { IsolatedRunResult, RunIsolatedOptions } from './isolated.ts'
