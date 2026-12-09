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
