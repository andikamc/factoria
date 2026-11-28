import { definePlugin } from '@factoria-js/core'
import { envDecryptCommand, envEncryptCommand } from './commands.ts'

const envCryptPlugin = definePlugin({
  name: '@factoria-js/env-crypt',
  boot({ extend }) {
    extend.command(envEncryptCommand)
    extend.command(envDecryptCommand)
  },
})

/** The `@factoria-js/env-crypt` plugin: adds `fct env:encrypt` and `fct env:decrypt`. */
export function envCrypt() {
  return envCryptPlugin()
}
