import { argon2, createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import { FactoriaError } from './errors.ts'
import type { Encrypter, HashOptions, Hasher, VerifyResult } from './contracts.ts'

const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const DEFAULT_HASH_OPTIONS: HashOptions = { memory: 19456, passes: 2, parallelism: 1, tagLength: 32 }

function parseKey(raw: string | undefined, label: string): Buffer {
  if (typeof raw === 'string' && raw.startsWith('base64:')) {
    const encoded = raw.slice('base64:'.length)
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      const key = Buffer.from(encoded, 'base64')
      if (key.length === KEY_BYTES) return key
    }
  }
  throw new FactoriaError('FCT_E031', `${label} must be "base64:" followed by ${KEY_BYTES} random bytes.`)
}

/** AES-256-GCM encrypter. Keys are `base64:<32 bytes>`; decrypt tries `key`, then each of `previousKeys`. */
export function createEncrypter(options: { readonly key: string | undefined; readonly previousKeys?: readonly string[] }): Encrypter {
  const current = parseKey(options.key, 'APP_KEY')
  const keys = [current, ...(options.previousKeys ?? []).map((key, index) => parseKey(key, `APP_PREVIOUS_KEYS[${index}]`))]

  const decryptWith = (key: Buffer, iv: Buffer, ciphertext: Buffer, tag: Buffer, purpose: string): Buffer | undefined => {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES })
      decipher.setAAD(Buffer.from(purpose, 'utf8'))
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
      return undefined
    }
  }

  const decryptBytes = (payload: string, purpose = ''): Uint8Array => {
    const parts = typeof payload === 'string' ? payload.split('.') : []
    const [version, ivPart, dataPart, tagPart] = parts
    if (parts.length === 4 && version === 'v1' && ivPart !== undefined && dataPart !== undefined && tagPart !== undefined) {
      const iv = Buffer.from(ivPart, 'base64url')
      const tag = Buffer.from(tagPart, 'base64url')
      if (iv.length === IV_BYTES && tag.length === TAG_BYTES) {
        const ciphertext = Buffer.from(dataPart, 'base64url')
        for (const key of keys) {
          const plain = decryptWith(key, iv, ciphertext, tag, purpose)
          if (plain !== undefined) return new Uint8Array(plain)
        }
      }
    }
    throw new FactoriaError('FCT_E030', 'Decryption failed: the payload is invalid, was tampered with, or was encrypted with another key or purpose.')
  }

  // One sub-key per (key, purpose) is derived on demand and cached, so each index is a cheap HMAC.
  const blindKeys = new Map<string, Buffer>()
  const blindSubKey = (key: Buffer, purpose: string): Buffer => {
    const cacheKey = `${key.toString('base64')}\u0000${purpose}`
    let sub = blindKeys.get(cacheKey)
    if (sub === undefined) {
      sub = Buffer.from(hkdfSync('sha256', key, Buffer.from('factoria-blind-index', 'utf8'), Buffer.from(purpose, 'utf8'), KEY_BYTES))
      blindKeys.set(cacheKey, sub)
    }
    return sub
  }

  return {
    blindIndexes(value, purpose) {
      return keys.map((key) => createHmac('sha256', blindSubKey(key, purpose)).update(value, 'utf8').digest('base64url'))
    },
    encrypt(value, purpose = '') {
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv('aes-256-gcm', current, iv, { authTagLength: TAG_BYTES })
      cipher.setAAD(Buffer.from(purpose, 'utf8'))
      const data = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value)
      const ciphertext = Buffer.concat([cipher.update(data), cipher.final()])
      return ['v1', iv.toString('base64url'), ciphertext.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.')
    },
    decrypt: (payload, purpose) => Buffer.from(decryptBytes(payload, purpose)).toString('utf8'),
    decryptBytes,
  }
}

interface ParsedHash {
  readonly memory: number
  readonly passes: number
  readonly parallelism: number
  readonly salt: Buffer
  readonly hash: Buffer
}

const noPad = (buffer: Buffer): string => buffer.toString('base64').replace(/=+$/, '')

function parsePhc(phc: string): ParsedHash | undefined {
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(phc)
  if (match === null) return undefined
  const [, m, t, p, salt, hash] = match
  if (m === undefined || t === undefined || p === undefined || salt === undefined || hash === undefined) return undefined
  return { memory: Number(m), passes: Number(t), parallelism: Number(p), salt: Buffer.from(salt, 'base64'), hash: Buffer.from(hash, 'base64') }
}

function derive(password: string, salt: Buffer, params: Pick<HashOptions, 'memory' | 'passes' | 'parallelism' | 'tagLength'>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      { message: Buffer.from(password, 'utf8'), nonce: salt, parallelism: params.parallelism, tagLength: params.tagLength, memory: params.memory, passes: params.passes },
      (error, key) => (error === null ? resolve(key) : reject(error)),
    )
  })
}

/** Argon2id password hasher producing PHC strings; defaults follow the OWASP minimum. */
export function createHasher(options: Partial<HashOptions> = {}): Hasher {
  const settings: HashOptions = { ...DEFAULT_HASH_OPTIONS, ...options }

  const make = async (password: string): Promise<string> => {
    const salt = randomBytes(16)
    const hash = await derive(password, salt, settings)
    return `$argon2id$v=19$m=${settings.memory},t=${settings.passes},p=${settings.parallelism}$${noPad(salt)}$${noPad(hash)}`
  }

  const verify = async (hash: string, password: string): Promise<boolean> => {
    const parsed = typeof hash === 'string' ? parsePhc(hash) : undefined
    if (parsed === undefined) return false
    try {
      const actual = await derive(password, parsed.salt, {
        memory: parsed.memory,
        passes: parsed.passes,
        parallelism: parsed.parallelism,
        tagLength: parsed.hash.length,
      })
      return actual.length === parsed.hash.length && timingSafeEqual(actual, parsed.hash)
    } catch {
      // Parameters outside what argon2 accepts can never match.
      return false
    }
  }

  const needsRehash = (hash: string): boolean => {
    const parsed = parsePhc(hash)
    return (
      parsed === undefined ||
      parsed.memory !== settings.memory ||
      parsed.passes !== settings.passes ||
      parsed.parallelism !== settings.parallelism ||
      parsed.hash.length !== settings.tagLength
    )
  }

  const verifyAndRehash = async (hash: string, password: string): Promise<VerifyResult> => {
    const valid = await verify(hash, password)
    return { valid, rehashed: valid && needsRehash(hash) ? await make(password) : undefined }
  }

  return { make, verify, needsRehash, verifyAndRehash }
}
