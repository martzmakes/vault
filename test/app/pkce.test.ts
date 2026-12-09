import { describe, expect, it } from "vitest";
import { codeChallengeS256, generateCodeVerifier, randomState } from "../../app/web/auth/pkce.js";

const UNRESERVED_RE = /^[A-Za-z0-9\-._~]+$/;

describe("pkce", () => {
  it("generates a verifier of 43-128 unreserved characters", () => {
    const verifier = generateCodeVerifier();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(verifier).toMatch(UNRESERVED_RE);
  });

  it("generates different verifiers on each call", () => {
    const a = generateCodeVerifier();
    const b = generateCodeVerifier();
    expect(a).not.toBe(b);
  });

  it("computes the RFC 7636 appendix B known-answer S256 challenge", async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = await codeChallengeS256(verifier);
    expect(challenge).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("produces a base64url challenge with no padding", async () => {
    const verifier = generateCodeVerifier();
    const challenge = await codeChallengeS256(verifier);
    expect(challenge).not.toMatch(/[+/=]/);
  });

  it("generates a non-empty, varying state value", () => {
    const a = randomState();
    const b = randomState();
    expect(a.length).toBeGreaterThan(0);
    expect(a).not.toBe(b);
  });

  it("accepts an injected crypto implementation", async () => {
    const verifier = generateCodeVerifier(globalThis.crypto);
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    const challenge = await codeChallengeS256(verifier, globalThis.crypto);
    expect(challenge).not.toMatch(/[+/=]/);
    const state = randomState(globalThis.crypto);
    expect(state.length).toBeGreaterThan(0);
  });
});
