/**
 * Public API of `@factoria/env-crypt`: `fct env:encrypt` and `fct env:decrypt`,
 * registered through a plugin so `@factoria/console` stays unchanged.
 */
export { ENV_KEY_NAME, envDecryptCommand, envEncryptCommand } from './commands.ts'
export { VALUE_PREFIX, WHOLE_FILE_MARKER, decryptEnv, encryptEnv, generateEnvKey } from './crypt.ts'
export { envCrypt } from './plugin.ts'
