import { definePlugin } from '@factoria/core'
import { envDecryptCommand, envEncryptCommand } from './commands.ts'

const envCryptPlugin = definePlugin({
  name: '@factoria/env-crypt',
  boot({ extend }) {
    extend.command(envEncryptCommand)
    extend.command(envDecryptCommand)
  },
})

/** The `@factoria/env-crypt` plugin: adds `fct env:encrypt` and `fct env:decrypt`. */
export function envCrypt() {
  return envCryptPlugin()
}
