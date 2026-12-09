// RFC 7636 PKCE helpers for the web app's authorization-code flow against
// src/oauth/handler.ts. Pure: no DOM, no storage, no network. Every function
// takes an optional `cryptoImpl` (defaulting to `globalThis.crypto`) so tests
// can inject the Node 22 WebCrypto implementation explicitly without this
// module ever touching `window`/`document` at load time.

/** RFC 7636 §4.1 "unreserved" alphabet: ALPHA / DIGIT / "-" / "." / "_" / "~". */
const UNRESERVED_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";

/** Code verifiers in the middle of the allowed 43-128 char range (RFC 7636 §4.1). */
const VERIFIER_LENGTH = 64;

/** base64url (RFC 4648 §5), no padding, of raw bytes. */
function base64urlFromBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** A random RFC 7636 code_verifier, 43-128 characters from the unreserved alphabet. */
export function generateCodeVerifier(cryptoImpl: Crypto = globalThis.crypto): string {
  const bytes = new Uint8Array(VERIFIER_LENGTH);
  cryptoImpl.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) {
    out += UNRESERVED_ALPHABET[byte % UNRESERVED_ALPHABET.length];
  }
  return out;
}

/** RFC 7636 §4.2 S256 code_challenge: base64url(SHA-256(ASCII(verifier))), no padding. */
export async function codeChallengeS256(verifier: string, cryptoImpl: Crypto = globalThis.crypto): Promise<string> {
  const data = new TextEncoder().encode(verifier);
  const digest = await cryptoImpl.subtle.digest("SHA-256", data);
  return base64urlFromBytes(new Uint8Array(digest));
}

/** A random opaque `state` value for the authorize request / callback round trip. */
export function randomState(cryptoImpl: Crypto = globalThis.crypto): string {
  const bytes = new Uint8Array(16);
  cryptoImpl.getRandomValues(bytes);
  return base64urlFromBytes(bytes);
}
