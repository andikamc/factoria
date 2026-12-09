/**
 * Test-only MaxMind DB writer: builds a small `.mmdb` in memory so the tests need no binary fixture.
 * It follows https://maxmind.github.io/MaxMind-DB/ (format 2.0) and covers every data type the reader decodes.
 */

/** A value the writer can encode. Plain strings, booleans, arrays and objects map to their own types. */
export type Value = string | number | bigint | boolean | Uint8Array | readonly Value[] | { readonly [key: string]: Value } | Tagged

/** A value with an explicit MaxMind type, for numbers, bytes and pointers. */
export type Tagged =
  | { readonly tag: 'u16' | 'u32' | 'u64' | 'u128'; readonly value: number | bigint }
  | { readonly tag: 'i32'; readonly value: number }
  | { readonly tag: 'f64' | 'f32'; readonly value: number }
  | { readonly tag: 'bytes'; readonly value: Uint8Array }
  /** A pointer to an absolute offset in the data section. */
  | { readonly tag: 'ptr'; readonly to: number }

/** One record of the search tree: an address prefix in bits, and the value stored for it. */
export interface Entry {
  readonly bits: string
  readonly value: Value
}

export interface BuildOptions {
  readonly ipVersion: 4 | 6
  readonly recordSize?: 24 | 28 | 32
  readonly databaseType?: string
  readonly entries: readonly Entry[]
  /** Values stored in the data section before any entry, so pointers can refer to them. */
  readonly extras?: readonly Value[]
  readonly languages?: readonly string[]
  readonly description?: Readonly<Record<string, string>>
  readonly buildEpoch?: number
  readonly binaryFormatMinorVersion?: number
  /** Metadata keys to leave out, to test that a missing key is rejected. */
  readonly omitMetadata?: readonly string[]
  /** Replaces the metadata map entirely (for malformed metadata). */
  readonly rawMetadata?: Value
}

const MARKER = Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1')
const TYPE = { string: 2, double: 3, bytes: 4, u16: 5, u32: 6, map: 7, i32: 8, u64: 9, u128: 10, array: 11, bool: 14, f32: 15 } as const

/** The bits of a dotted IPv4 address, followed by an optional prefix length. */
export function ipv4Bits(address: string): string {
  return address
    .split('.')
    .map((octet) => Number(octet).toString(2).padStart(8, '0'))
    .join('')
}

/** The bits of a fully written IPv6 address (no `::` shorthand), eight groups of four hex digits. */
export function ipv6Bits(address: string): string {
  return address
    .split(':')
    .map((group) => Number.parseInt(group, 16).toString(2).padStart(16, '0'))
    .join('')
}

/** The control byte(s) of a value: type, then the extended type byte when needed, then the size bytes. */
function control(type: number, size: number): number[] {
  const head = type <= 7 ? type << 5 : 0
  const ext = type > 7 ? [type - 7] : []
  if (size < 29) return [head | size, ...ext]
  if (size < 285) return [head | 29, ...ext, size - 29]
  if (size < 65821) {
    const rest = size - 285
    return [head | 30, ...ext, rest >> 8, rest & 0xff]
  }
  const rest = size - 65821
  return [head | 31, ...ext, rest >> 16, (rest >> 8) & 0xff, rest & 0xff]
}

function unsignedBytes(value: number | bigint): number[] {
  const out: number[] = []
  for (let rest = BigInt(value); rest > 0n; rest >>= 8n) out.unshift(Number(rest & 0xffn))
  return out
}

/** Encodes one value to the bytes the format defines for its type. */
function encode(value: Value): number[] {
  if (typeof value === 'string') {
    const bytes = [...Buffer.from(value, 'utf8')]
    return [...control(TYPE.string, bytes.length), ...bytes]
  }
  if (typeof value === 'boolean') return control(TYPE.bool, value ? 1 : 0)
  if (typeof value === 'number') {
    const bytes = Buffer.alloc(8)
    bytes.writeDoubleBE(value)
    return [...control(TYPE.double, 8), ...bytes]
  }
  if (typeof value === 'bigint') return encode({ tag: 'u64', value })
  if (value instanceof Uint8Array) return encode({ tag: 'bytes', value })
  if (Array.isArray(value)) {
    return [...control(TYPE.array, value.length), ...value.flatMap((item) => encode(item))]
  }
  if (!('tag' in value)) {
    const entries = Object.entries(value as Record<string, Value>)
    return [...control(TYPE.map, entries.length), ...entries.flatMap(([key, item]) => [...encode(key), ...encode(item)])]
  }
  const tagged = value as Tagged
  switch (tagged.tag) {
    case 'u16':
    case 'u32':
    case 'u64':
    case 'u128': {
      const bytes = unsignedBytes(tagged.value as number | bigint)
      return [...control(TYPE[tagged.tag], bytes.length), ...bytes]
    }
    case 'i32': {
      const v = tagged.value as number
      const raw = v < 0 ? v + 2 ** 32 : v
      const bytes = v < 0 ? [raw >>> 24, (raw >>> 16) & 0xff, (raw >>> 8) & 0xff, raw & 0xff] : unsignedBytes(raw)
      return [...control(TYPE.i32, bytes.length), ...bytes]
    }
    case 'f64': {
      const bytes = Buffer.alloc(8)
      bytes.writeDoubleBE(tagged.value as number)
      return [...control(TYPE.double, 8), ...bytes]
    }
    case 'f32': {
      const bytes = Buffer.alloc(4)
      bytes.writeFloatBE(tagged.value as number)
      return [...control(TYPE.f32, 4), ...bytes]
    }
    case 'bytes': {
      const data = tagged.value as Uint8Array
      return [...control(TYPE.bytes, data.length), ...data]
    }
    case 'ptr': {
      const to = (tagged as { readonly to: number }).to
      if (to < 2048) return [0x20 | ((to >> 8) & 0x07), to & 0xff]
      const rest = to - 2048
      return [0x20 | 0x08 | ((rest >> 16) & 0x07), (rest >> 8) & 0xff, rest & 0xff]
    }
  }
  throw new Error('unreachable tag')
}

/** Sets the bytes of one node: two records of `recordSize` bits, big-endian, as the format lays them out. */
function writeNode(tree: Buffer, node: number, nodeBytes: number, left: number, right: number, recordSize: 24 | 28 | 32): void {
  const o = node * nodeBytes
  if (recordSize === 24) {
    tree.writeUIntBE(left, o, 3)
    tree.writeUIntBE(right, o + 3, 3)
  } else if (recordSize === 32) {
    tree.writeUInt32BE(left, o)
    tree.writeUInt32BE(right, o + 4)
  } else {
    tree[o] = (left >> 16) & 0xff
    tree[o + 1] = (left >> 8) & 0xff
    tree[o + 2] = left & 0xff
    tree[o + 3] = (((left >> 24) & 0x0f) << 4) | ((right >> 24) & 0x0f)
    tree[o + 4] = (right >> 16) & 0xff
    tree[o + 5] = (right >> 8) & 0xff
    tree[o + 6] = right & 0xff
  }
}

/** The search-tree record of a child: the node id, the empty marker, or a data offset past the node section. */
function recordOf(child: Child, ids: ReadonlyMap<Node, number>, leafOffsets: ReadonlyMap<Leaf, number>, nodeCount: number): number {
  if (child === undefined) return nodeCount
  if (child.kind === 'node') return ids.get(child)!
  return nodeCount + 16 + leafOffsets.get(child)!
}

interface Node {
  readonly kind: 'node'
  readonly children: [Child, Child]
}
interface Leaf {
  readonly kind: 'leaf'
  readonly value: Value
}
type Child = Node | Leaf | undefined

/** Builds a complete MaxMind DB file. */
export function buildMmdb(options: BuildOptions): Buffer {
  const recordSize = options.recordSize ?? 24
  const root: Node = { kind: 'node', children: [undefined, undefined] }
  for (const entry of options.entries) {
    let node = root
    for (let i = 0; i < entry.bits.length; i++) {
      const bit = entry.bits[i] === '1' ? 1 : 0
      if (i === entry.bits.length - 1) {
        node.children[bit] = { kind: 'leaf', value: entry.value }
        break
      }
      let next = node.children[bit]
      if (next === undefined || next.kind !== 'node') {
        next = { kind: 'node', children: [undefined, undefined] }
        node.children[bit] = next
      }
      node = next
    }
  }

  // Number the nodes breadth first, so the root is node 0.
  const ids = new Map<Node, number>([[root, 0]])
  const queue: Node[] = [root]
  for (let i = 0; i < queue.length; i++) {
    for (const child of queue[i]!.children) {
      if (child?.kind === 'node' && !ids.has(child)) {
        ids.set(child, queue.length)
        queue.push(child)
      }
    }
  }
  const nodeCount = queue.length
  const nodeBytes = (recordSize * 2) / 8
  const leaves: Leaf[] = []
  for (const node of queue) for (const child of node.children) if (child?.kind === 'leaf') leaves.push(child)

  // Extras first, then one record per leaf; a leaf's offset is where its own bytes start.
  const extraBytes: number[] = []
  for (const extra of options.extras ?? []) extraBytes.push(...encode(extra))
  const leafOffsets = new Map<Leaf, number>()
  for (const leaf of leaves) {
    leafOffsets.set(leaf, extraBytes.length)
    extraBytes.push(...encode(leaf.value))
  }
  const data = Buffer.from(extraBytes)

  const tree = Buffer.alloc(nodeCount * nodeBytes)
  queue.forEach((node, index) => {
    writeNode(tree, index, nodeBytes, recordOf(node.children[0], ids, leafOffsets, nodeCount), recordOf(node.children[1], ids, leafOffsets, nodeCount), recordSize)
  })

  const metadata: Record<string, Value> = {
    node_count: { tag: 'u32', value: nodeCount },
    record_size: { tag: 'u16', value: recordSize },
    ip_version: { tag: 'u16', value: options.ipVersion },
    database_type: options.databaseType ?? 'Test-Database',
    languages: options.languages ?? ['en'],
    binary_format_major_version: { tag: 'u16', value: 2 },
    binary_format_minor_version: { tag: 'u16', value: options.binaryFormatMinorVersion ?? 0 },
    build_epoch: { tag: 'u64', value: options.buildEpoch ?? 1_700_000_000 },
    description: options.description ?? { en: 'Test database' },
  }
  for (const key of options.omitMetadata ?? []) delete metadata[key]
  const metaBytes = Buffer.from(encode(options.rawMetadata ?? metadata))

  return Buffer.concat([tree, Buffer.alloc(16), data, MARKER, metaBytes])
}
