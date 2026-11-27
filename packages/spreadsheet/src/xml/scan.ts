/**
 * A small streaming XML tokenizer for SpreadsheetML, so reading needs no XML library.
 *
 * It reports start tags (with attributes), end tags and text, as chunks arrive. It is deliberately not a
 * general XML parser: a `<!DOCTYPE` is refused outright, so no entity can be declared and none can expand
 * (the "billion laughs" class of attack is impossible); only the five predefined entities and numeric
 * character references are decoded. Comments, processing instructions and CDATA are handled.
 */

export interface XmlHandler {
  open(name: string, attributes: Readonly<Record<string, string>>, selfClosing: boolean): void
  close(name: string): void
  text(text: string): void
}

/** The document uses something this tokenizer refuses (a DOCTYPE) or is cut off mid-tag. */
export class XmlScanError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'XmlScanError'
  }
}

const ENTITY = /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g

export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(ENTITY, (_match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
    }
    const code = entity[1] === 'x' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10)
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })
}

/** Local name: `x:row` and `row` are the same element (Excel and LibreOffice both may prefix). */
const local = (name: string): string => {
  const colon = name.indexOf(':')
  return colon === -1 ? name : name.slice(colon + 1)
}

const EMPTY: Readonly<Record<string, string>> = Object.freeze({})

const isSpace = (code: number): boolean => code === 32 || code === 9 || code === 10 || code === 13

/**
 * Parses the inside of a tag between `<` and `>`. Hand-written rather than a regex: a sheet of a million
 * rows has tens of millions of tags, and this is the reader's hot path.
 */
function parseTag(body: string, handler: XmlHandler): void {
  if (body.charCodeAt(0) === 47 /* / */) {
    handler.close(local(body.slice(1).trim()))
    return
  }
  let end = body.length
  while (end > 0 && isSpace(body.charCodeAt(end - 1))) end--
  const selfClosing = body.charCodeAt(end - 1) === 47
  if (selfClosing) end--
  let at = 0
  while (at < end && !isSpace(body.charCodeAt(at))) at++
  const name = local(body.slice(0, at))
  let attributes = EMPTY
  while (at < end) {
    while (at < end && isSpace(body.charCodeAt(at))) at++
    if (at >= end) break
    const nameStart = at
    while (at < end && body.charCodeAt(at) !== 61 /* = */ && !isSpace(body.charCodeAt(at))) at++
    const key = body.slice(nameStart, at)
    while (at < end && body.charCodeAt(at) !== 61) at++
    at++ // '='
    while (at < end && isSpace(body.charCodeAt(at))) at++
    const quote = body[at]
    if (quote !== '"' && quote !== "'") break
    const close = body.indexOf(quote, at + 1)
    if (close === -1) break
    if (attributes === EMPTY) attributes = {}
    ;(attributes as Record<string, string>)[local(key)] = decodeEntities(body.slice(at + 1, close))
    at = close + 1
  }
  handler.open(name, attributes, selfClosing)
  if (selfClosing) handler.close(name)
}

/** Index of the `>` that ends the tag starting at `from`, skipping `>` inside quoted attribute values. */
function tagEnd(buffer: string, from: number): number {
  let quote = ''
  for (let index = from; index < buffer.length; index++) {
    const char = buffer[index]
    if (quote !== '') {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '>') return index
  }
  return -1
}

export class XmlScanner {
  readonly #handler: XmlHandler
  #buffer = ''

  constructor(handler: XmlHandler) {
    this.#handler = handler
  }

  write(chunk: string): void {
    this.#buffer += chunk
    this.#drain(false)
  }

  end(): void {
    this.#drain(true)
    if (this.#buffer.trim() !== '') throw new XmlScanError('The XML ends inside a tag.')
  }

  #drain(final: boolean): void {
    const buffer = this.#buffer
    let at = 0
    for (;;) {
      const open = buffer.indexOf('<', at)
      if (open === -1) {
        // Text up to the end: keep it until the next '<' so one text node is not split mid-entity.
        if (final && at < buffer.length) this.#emitText(buffer.slice(at))
        at = final ? buffer.length : at
        break
      }
      if (open > at) this.#emitText(buffer.slice(at, open))
      const next = buffer.charCodeAt(open + 1)
      if (next !== 33 /* ! */ && next !== 63 /* ? */ && !Number.isNaN(next)) {
        const gt = buffer.indexOf('>', open + 1)
        if (gt === -1) {
          at = open
          break
        }
        // A '>' inside a quoted attribute value would end the tag early, so a tag with quotes is scanned
        // properly; only the tag's own text is searched, never the rest of the buffer.
        let quoted = false
        for (let index = open + 1; index < gt; index++) {
          const code = buffer.charCodeAt(index)
          if (code === 34 /* " */ || code === 39 /* ' */) {
            quoted = true
            break
          }
        }
        const end = quoted ? tagEnd(buffer, open + 1) : gt
        if (end === -1) {
          at = open
          break
        }
        parseTag(buffer.slice(open + 1, end), this.#handler)
        at = end + 1
        continue
      }
      if (buffer.startsWith('<!--', open)) {
        const end = buffer.indexOf('-->', open + 4)
        if (end === -1) {
          at = open
          break
        }
        at = end + 3
        continue
      }
      if (buffer.startsWith('<![CDATA[', open)) {
        const end = buffer.indexOf(']]>', open + 9)
        if (end === -1) {
          at = open
          break
        }
        this.#handler.text(buffer.slice(open + 9, end))
        at = end + 3
        continue
      }
      if (buffer.startsWith('<!', open)) {
        // DOCTYPE or any other declaration: refused, so no entity can ever be defined.
        if (buffer.length - open >= 9 || final) {
          if (buffer.slice(open, open + 9).toUpperCase().startsWith('<!DOCTYPE') || final) throw new XmlScanError('A DOCTYPE or other declaration is not allowed in a workbook part.')
        }
        at = open
        break
      }
      if (buffer.startsWith('<?', open)) {
        const end = buffer.indexOf('?>', open + 2)
        if (end === -1) {
          at = open
          break
        }
        at = end + 2
        continue
      }
      const end = tagEnd(buffer, open + 1)
      if (end === -1) {
        at = open
        break
      }
      parseTag(buffer.slice(open + 1, end), this.#handler)
      at = end + 1
    }
    // Keep only what is not consumed yet. Text before a pending '<' was already emitted.
    this.#buffer = buffer.slice(at)
    if (!final && this.#buffer !== '' && !this.#buffer.startsWith('<')) {
      // Unfinished text: emit what is safe (everything before a trailing partial entity).
      const amp = this.#buffer.lastIndexOf('&')
      const cut = amp !== -1 && !this.#buffer.includes(';', amp) ? amp : this.#buffer.length
      if (cut > 0) {
        this.#emitText(this.#buffer.slice(0, cut))
        this.#buffer = this.#buffer.slice(cut)
      }
    }
  }

  #emitText(raw: string): void {
    if (raw !== '') this.#handler.text(decodeEntities(raw))
  }
}

/** Scans a whole document held in memory (the small parts: workbook, rels, styles). */
export function scanXml(xml: string, handler: XmlHandler): void {
  const scanner = new XmlScanner(handler)
  scanner.write(xml)
  scanner.end()
}
