# @factoria-js/qrcode

- **Version**: `1.3.0`
- **Directory**: `packages/qrcode`
- **Description**: Factoria QR code and Code 128 barcodes as SVG, without dependencies

## README

# @factoria-js/qrcode

Factoria QR code and Code 128 barcodes as SVG, without dependencies.

- `qrMatrix(text, ecc, options?)` builds a QR Model 2 symbol (ISO/IEC 18004): numeric, alphanumeric and byte modes, versions 1–40, Reed–Solomon error correction, all eight masks with penalty scoring, and format and version information.
- `qrSvg(text, options?)` renders the symbol as one compact `<path>` with a quiet zone.
- `code128Svg(text, options?)` renders a Code 128 (set B or C, chosen automatically) barcode as SVG.
- `escapeXml(text)` escapes text for SVG and XML.

Invalid input throws `FactoriaError` with code `FCT_E164`.

## Usage

```ts
import { qrSvg, code128Svg } from '@factoria-js/qrcode'

const qr = qrSvg('https://factoria.dev/', { ecc: 'Q', size: 256 })
const bars = code128Svg('SKU-000123', { height: 80, showText: true })
```

```ts
import { qrMatrix } from '@factoria-js/qrcode'

const matrix = qrMatrix('HELLO WORLD', 'Q')
console.log(matrix.version, matrix.size, matrix.mask)
```

## Options

- `ecc`: `'L' | 'M' | 'Q' | 'H'`, default `'M'`. The encoder raises the level when the data still fits at the higher level.
- `mask`: force a mask from 0 to 7. By default the best mask is chosen by penalty score.
- `margin`: quiet-zone width in modules, default `4`.
- `size`: output width in pixels. Default is one pixel per module.
- `color` and `background`: a CSS colour or `'none'`.

## Third-party

This package contains code and tables derived from two projects. Both are used with their licence notices kept.

### Project Nayuki, QR Code generator (MIT)

The error-correction tables in `src/qr-tables.ts` come from Nayuki's `qrcodegen.ts`, and the encoder follows its algorithm. The reference test vectors were produced with that library.

- Source: https://github.com/nayuki/QR-Code-generator
- Reference file: https://raw.githubusercontent.com/nayuki/QR-Code-generator/master/typescript-javascript/qrcodegen.ts

```
Copyright (c) Project Nayuki. (MIT License)
https://www.nayuki.io/page/qr-code-generator-library

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:
- The above copyright notice and this permission notice shall be included in
  all copies or substantial portions of the Software.
- The Software is provided "as is", without warranty of any kind, express or
  implied, including but not limited to the warranties of merchantability,
  fitness for a particular purpose and noninfringement. In no event shall the
  authors or copyright holders be liable for any claim, damages or other
  liability, whether in an action of contract, tort or otherwise, arising from,
  out of or in connection with the Software or the use or other dealings in the
  Software.
```

### ZXing, Code 128 patterns (Apache-2.0)

The Code 128 bar-pattern table in `src/code128-patterns.ts` is copied from ZXing's `Code128Reader`. Only the table values are used. Copyright 2008 ZXing authors.

- Source: https://github.com/zxing/zxing
- Reference file: https://raw.githubusercontent.com/zxing/zxing/master/core/src/main/java/com/google/zxing/oned/Code128Reader.java
- Licence: Apache License 2.0, https://www.apache.org/licenses/LICENSE-2.0

## Public entry point

`packages/qrcode/src/index.ts`

```ts
/**
 * Factoria QR code and Code 128 barcodes as SVG, without dependencies.
 *
 * QR symbols follow ISO/IEC 18004 Model 2 (byte, numeric and alphanumeric modes, versions 1 to 40, all four ECC
 * levels, all eight masks). The error-correction tables and the encoding steps follow Project Nayuki's QR Code
 * generator (MIT License). Code 128 bar patterns come from ZXing (Apache License 2.0). See the README's Third-party section.
 */
export { qrMatrix } from './qr.ts'
export type { QrEcc, QrMatrix, QrMatrixOptions, QrMode } from './qr.ts'
export { code128Svg, escapeXml, qrSvg } from './svg.ts'
export type { Code128SvgOptions, QrSvgOptions } from './svg.ts'
```
