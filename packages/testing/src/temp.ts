import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Creates a fresh directory under the OS temp folder for `await using dir = await tempDir()`. Disposal removes it
 * and everything in it.
 */
export async function tempDir(prefix = 'fct-test-'): Promise<{ readonly path: string; [Symbol.asyncDispose](): Promise<void> }> {
  const path = await mkdtemp(join(tmpdir(), prefix))
  return {
    path,
    [Symbol.asyncDispose]: () => rm(path, { recursive: true, force: true }),
  }
}
