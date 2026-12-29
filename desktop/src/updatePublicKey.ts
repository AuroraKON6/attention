/**
 * Frozen production update-signing public key (Ed25519, SPKI DER, Base64).
 *
 * This constant is compiled into the main process and injected explicitly into the
 * Updater. It must never be replaced at runtime (no environment variable override):
 * the matching private key lives only in the release environment and signs the final
 * uploaded `latest.json` bytes. Tests inject their own independent key pair instead.
 */
export const UPDATE_PUBLIC_KEY_SPKI_B64 = 'MCowBQYDK2VwAyEAItS0sUpdtr6lxGdLoAMfEBb2yjt+3PsTd4NAHTuNMCQ='
