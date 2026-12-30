/** The QR code for an MFA enrolment: the otpauth:// link as an SVG, error correction level M like GoTrue. */
import encodeQR from 'qr'

/** On a white square: the library leaves the background clear, and a QR code on a dark page cannot be read. */
export const qrSvg = (text: string): string =>
  encodeQR(text, 'svg', { ecc: 'medium', border: 4 }).replace('>', '><rect width="100%" height="100%" fill="#ffffff"/>')
