# @factoria-js/qrcode

QR Code (ISO/IEC 18004, Model 2) and Code 128 barcodes as SVG. Numeric, alphanumeric and byte modes, versions 1 to
40, Reed–Solomon error correction, all eight masks with penalty scoring, and the format and version information.
No dependency and no `eval`.

```ts
import { qrSvg, code128Svg } from '@factoria-js/qrcode'

const qr = qrSvg('https://factoria.id/', { ecc: 'Q', size: 256 })
const bars = code128Svg('SKU-000123', { height: 80, showText: true })
void qr
void bars
```

```ts
import { qrMatrix } from '@factoria-js/qrcode'

const matrix = qrMatrix('HELLO WORLD', 'Q')
const squares = matrix.size * matrix.size
void squares
```

`ecc` is `L`, `M`, `Q` or `H` (default `M`). The encoder raises the level while the data still fits the same version.
`mask` forces a pattern from 0 to 7; by default the lowest-penalty one is chosen. `margin` is the quiet zone in
modules (default 4), `size` the output width in pixels, and `color`/`background` any CSS colour or `'none'`.

Input that does not fit, is empty, or names a mask outside 0–7 throws `FCT_E149`.

## Credit

The error-correction tables follow Project Nayuki's generator (MIT), and the Code 128 bar patterns come from ZXing
(Apache-2.0). Both notices are kept in the source.
