import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'

const directories: string[] = []

export function tempFile(name: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'fct-spreadsheet-'))
  directories.push(directory)
  return join(directory, name)
}

export function cleanup(): void {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
}

/**
 * openpyxl is an independent XLSX implementation (the one most Python data tools use). When it opens a file
 * and reads the same values back, the file is valid outside this package's own reader. Tests that need it
 * skip with the reason when it is missing, like the engine suites skip without Docker.
 */
export function openpyxlAvailable(): string | undefined {
  const probe = spawnSync('python3', ['-c', 'import openpyxl, sys; sys.stdout.write(openpyxl.__version__)'], { encoding: 'utf8' })
  return probe.status === 0 ? undefined : 'python3 with openpyxl is not installed (pip install openpyxl)'
}

/** Runs `script` with python3, `path` as argv[1], and returns its stdout parsed as JSON. */
export function openpyxl<T>(path: string, script: string): T {
  const result = spawnSync('python3', ['-c', `import json, sys, warnings\nwarnings.simplefilter('error')\nimport openpyxl\n${script}`, path], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`openpyxl failed: ${result.stderr}`)
  return JSON.parse(result.stdout) as T
}

/** openpyxl reads embedded pictures only when Pillow is installed too. */
export function openpyxlPicturesAvailable(): string | undefined {
  const probe = spawnSync('python3', ['-c', 'import openpyxl, PIL'], { encoding: 'utf8' })
  return probe.status === 0 ? undefined : 'python3 with openpyxl and Pillow is not installed (pip install openpyxl pillow)'
}

const pngChunk = (type: string, data: Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body) >>> 0, 8 + data.length)
  return out
}
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const pngIhdr = (width: number, height: number): Buffer => {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // colour type: RGB
  return pngChunk('IHDR', header)
}
/** A real PNG (8-bit RGB, one grey colour) that any decoder opens. `shade` changes the bytes, so two shades are two distinct pictures. */
export function pngBytes(width: number, height: number, shade = 0x80): Buffer {
  const stride = 1 + width * 3
  const raw = Buffer.alloc(height * stride, shade)
  for (let row = 0; row < height; row++) raw[row * stride] = 0 // filter type: none
  return Buffer.concat([PNG_SIGNATURE, pngIhdr(width, height), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))])
}
/** Only the signature and the IHDR chunk of a PNG: enough to read its size, not a decodable picture. */
export function pngHeader(width: number, height: number): Buffer {
  return Buffer.concat([PNG_SIGNATURE, pngIhdr(width, height)])
}
/** The first 13 bytes of a GIF: enough to read its size, not a decodable picture. */
export function gifHeader(width: number, height: number): Buffer {
  const out = Buffer.alloc(13)
  out.write('GIF89a', 0, 'latin1')
  out.writeUInt16LE(width, 6)
  out.writeUInt16LE(height, 8)
  return out
}
/** A JPEG up to its start-of-frame segment, with one APP1 segment of each size in `segments` (at most 65 533) before it. Not decodable. */
export function jpegHeader(width: number, height: number, segments: readonly number[] = []): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])]
  for (const size of segments) {
    const segment = Buffer.alloc(4 + size)
    segment[0] = 0xff
    segment[1] = 0xe1
    segment.writeUInt16BE(size + 2, 2)
    parts.push(segment)
  }
  const frame = Buffer.alloc(19)
  frame[0] = 0xff
  frame[1] = 0xc0
  frame.writeUInt16BE(17, 2)
  frame[4] = 8
  frame.writeUInt16BE(height, 5)
  frame.writeUInt16BE(width, 7)
  frame[9] = 3
  parts.push(frame)
  return Buffer.concat(parts)
}
