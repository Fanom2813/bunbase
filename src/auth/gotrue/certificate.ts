/** The certificate SAML shows the service provider's key in: self-signed, and for the same key and address the very one GoTrue makes. */
import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto'

const der = (tag: number, ...parts: Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts)
  const n = body.length
  const size = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]
  return Buffer.concat([Buffer.from([tag, ...size]), body])
}
const seq = (...parts: Uint8Array[]) => der(0x30, ...parts)
const oid = (hex: string) => der(0x06, Buffer.from(hex, 'hex'))
const SHA256_RSA = seq(oid('2a864886f70d01010b'), der(0x05))
const extension = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value))

/** GoTrue takes a key as base64 of its PKCS#1 form; PEM is taken too. */
export function privateKeyOf(text: string): KeyObject {
  const key = text.includes('-----BEGIN') ? createPrivateKey(text) : createPrivateKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'pkcs1' })
  const { modulusLength = 0, publicExponent } = key.asymmetricKeyDetails ?? {}
  if (key.asymmetricKeyType !== 'rsa' || modulusLength < 2048 || publicExponent !== 65537n) throw new Error('The SAML private key must be an RSA key of at least 2048 bits with the public exponent 65537')
  return key
}

/** @returns the certificate in DER */
export function selfSigned(key: KeyObject, host: string, encrypts: boolean): Buffer {
  const cn = `SAML 2.0 Certificate for ${host}`
  const name = seq(der(0x31, seq(oid('550403'), der(/^[A-Za-z0-9 '()+,./:=?-]*$/.test(cn) ? 0x13 : 0x0c, Buffer.from(cn)))))
  const usage = encrypts ? [4, 0x90] : [7, 0x80] // digitalSignature, and dataEncipherment
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([0])), SHA256_RSA, name,
    seq(der(0x17, Buffer.from('700101000000Z')), der(0x18, Buffer.from('21700101000000Z'))), name,
    createPublicKey(key.export({ type: 'pkcs8', format: 'pem' })).export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(extension('551d0f', true, der(0x03, Buffer.from(usage))), extension('551d11', false, seq(der(0x82, Buffer.from(`_samlsp.${host}`))))))
  )
  return seq(body, SHA256_RSA, der(0x03, Buffer.from([0]), sign('sha256', body, key)))
}
