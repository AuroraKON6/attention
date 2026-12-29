import { generateKeyPairSync, sign } from 'node:crypto'

// Independent test key pair: never the frozen production key. Each test process gets a
// fresh pair so a leaked test signature can never validate a production manifest.
const { publicKey, privateKey } = generateKeyPairSync('ed25519')

export const TEST_PUBLIC_KEY_SPKI_B64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')

/** Sign the exact manifest bytes; the detached file is Base64 plus a single trailing LF. */
export function signManifest(bytes) {
  return sign(null, bytes, privateKey).toString('base64') + '\n'
}

/** A second, unrelated key pair used to prove wrong-key signatures are rejected. */
export function otherKeyPair() {
  const pair = generateKeyPairSync('ed25519')
  return {
    publicB64: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    sign: bytes => sign(null, bytes, pair.privateKey).toString('base64') + '\n',
  }
}
