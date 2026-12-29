import { createPublicKey, verify, type KeyObject } from 'node:crypto'

/** Hard cap on the update manifest; the updater enforces the same limit while streaming. */
export const MAX_MANIFEST_BYTES = 512 * 1024

/** Ed25519 signatures are always exactly 64 bytes. */
export const SIGNATURE_BYTES = 64

/**
 * Decode the standalone ASCII `latest.json.sig` file: the Base64 of the 64-byte
 * Ed25519 signature over the final manifest bytes, with at most one trailing LF.
 * Anything else (extra lines, whitespace, wrong length) is rejected fail-closed.
 */
export function decodeSignature(sigText: string): Buffer {
  if (typeof sigText !== 'string') throw Error('更新签名格式无效')
  const text = sigText.endsWith('\n') ? sigText.slice(0, -1) : sigText
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw Error('更新签名格式无效')
  const bytes = Buffer.from(text, 'base64')
  if (bytes.length !== SIGNATURE_BYTES) throw Error('更新签名长度无效')
  return bytes
}

/** Load the frozen SPKI DER Base64 public key; a malformed key is rejected, never ignored. */
export function loadUpdatePublicKey(publicKeySpkiDerB64: string): KeyObject {
  if (typeof publicKeySpkiDerB64 !== 'string' || !publicKeySpkiDerB64) throw Error('更新公钥无效')
  let der: Buffer
  try {
    der = Buffer.from(publicKeySpkiDerB64, 'base64')
  } catch {
    throw Error('更新公钥无效')
  }
  try {
    return createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    throw Error('更新公钥无效')
  }
}

/**
 * Verify the FINAL uploaded manifest bytes against the detached Ed25519 signature.
 *
 * This must succeed before the caller JSON.parses the manifest, reads any
 * min_version/mandatory/version/url field, persists a mandatory floor or downloads a
 * package. Oversized manifests, malformed signatures and bad keys throw; a genuine
 * signature mismatch returns false. Both outcomes are fail-closed for the updater.
 */
export function verifyManifestSignature(
  manifestBytes: Buffer,
  sigText: string,
  publicKeySpkiDerB64: string,
): boolean {
  if (!Buffer.isBuffer(manifestBytes)) throw Error('更新清单无效')
  if (manifestBytes.length > MAX_MANIFEST_BYTES) throw Error('更新清单太大')
  const signature = decodeSignature(sigText)
  const key = loadUpdatePublicKey(publicKeySpkiDerB64)
  return verify(null, manifestBytes, key, signature)
}
