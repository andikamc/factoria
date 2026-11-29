# @factoria-js/env-crypt

- **Version**: `1.0.1`
- **Directory**: `packages/env-crypt`
- **Description**: Factoria env-crypt: fct env:encrypt and env:decrypt

## README

# @factoria-js/env-crypt

`fct env:encrypt` and `fct env:decrypt`: keep an encrypted copy of your `.env` in git. The commands are added by a plugin, so `@factoria-js/console` stays unchanged. No runtime dependencies; encryption is AES-256-GCM from `@factoria-js/core`.

## Set up

```ts
import { envCrypt } from '@factoria-js/env-crypt'

export const plugin = envCrypt()
```

Add `envCrypt()` to the `plugins` in `factoria.config.ts`; `fct --help` then lists both commands.

## Use

```sh
fct env:encrypt                 # .env → .env.encrypted (the whole file is one encrypted blob)
fct env:encrypt --readable      # keep NAME= visible, encrypt each value: NAME=enc:v1:<base64>
fct env:decrypt                 # .env.encrypted → .env
```

| Flag | Default | Meaning |
|---|---|---|
| `--file` | `.env` / `.env.encrypted` | input file |
| `--out` | `.env.encrypted` / `.env` | output file |
| `--readable` | off | (encrypt) keep names visible |
| `--force` | off | overwrite an existing output file |

The key is read from `FACTORIA_ENV_KEY` (`base64:` followed by 32 random bytes). When it is missing, `env:encrypt` generates one, prints it **once** and tells you to store it; keep it in your password manager or CI secrets, never in the repository.

## Guarantees

- **Byte-for-byte:** decrypting gives back the original file exactly, in both modes, including comments, blank lines, line endings (`\n`, `\r\n`), quotes, trailing comments and multi-line quoted values.
- **Tamper-evident:** any change to the encrypted file, a wrong key or a missing key is `FCT_E118`, and no plain file is written. In readable mode each value is bound to its name, so moving a value under another name also fails.
- **Private output:** files are written with mode `0600`.

## From code

```ts
import { decryptEnv, encryptEnv, generateEnvKey } from '@factoria-js/env-crypt'

const key = generateEnvKey()
const original = '# secrets\nDB_PASSWORD="p@ss word"   # prod\n'

export const readable = encryptEnv(original, key, { readable: true }) // DB_PASSWORD=enc:v1:…
export const restored = decryptEnv(readable, key) // === original
```

## Public entry point

`packages/env-crypt/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/env-crypt`: `fct env:encrypt` and `fct env:decrypt`,
 * registered through a plugin so `@factoria-js/console` stays unchanged.
 */
export { ENV_KEY_NAME, envDecryptCommand, envEncryptCommand } from './commands.ts'
export { VALUE_PREFIX, WHOLE_FILE_MARKER, decryptEnv, encryptEnv, generateEnvKey } from './crypt.ts'
export { envCrypt } from './plugin.ts'
```
