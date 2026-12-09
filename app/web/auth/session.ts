// Browser OAuth session: PKCE authorization-code flow against this app's
// same-origin authorization server (src/oauth/handler.ts) and in-memory
// access-token / sessionStorage refresh-token handling. Pure aside from the
// injected `storage`/`fetchImpl`/`navigate`/`cryptoImpl`: no module-load-time
// access to `window`/`document`/`sessionStorage`/`location`, so this can be
// unit tested with an in-memory Storage stub.
//
// Parameter names below are mirrored exactly from src/oauth/handler.ts
// (`handleAuthorize`, `handleToken`, `authorizationServerMetadata`,
// `redirectWithIssuer`) — see that file before changing any of them.

import { codeChallengeS256, generateCodeVerifier, randomState } from "./pkce.js";

export const REFRESH_TOKEN_KEY = "vault.refresh_token";
export const PKCE_KEY = "vault.pkce";

/** src/oauth/jwt.ts DEFAULT_SCOPE, also what authorizationServerMetadata() advertises in scopes_supported. */
const SCOPE = "mcp:read mcp:tools";

export interface SessionDeps {
  origin: string;
  storage: Storage;
  fetchImpl?: typeof fetch;
  navigate?: (url: string) => void;
  cryptoImpl?: Crypto;
}

interface StoredPkce {
  verifier: string;
  state: string;
  returnTo: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
}

function isStoredPkce(value: unknown): value is StoredPkce {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as StoredPkce).verifier === "string" &&
    typeof (value as StoredPkce).state === "string" &&
    typeof (value as StoredPkce).returnTo === "string"
  );
}

export class Session {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly resource: string;
  readonly mcpUrl: string;

  private readonly origin: string;
  private readonly storage: Storage;
  private readonly fetchImpl: typeof fetch;
  private readonly navigate: (url: string) => void;
  private readonly cryptoImpl: Crypto;
  private accessToken: string | null = null;
  // Concurrent 401s (e.g. the right rail's three independent get_* calls,
  // app/web/views/rail.ts) each call refresh() on their own. Without
  // de-duplication, the second caller reads the same not-yet-rotated
  // refresh token the first already redeemed, the server rejects the reuse,
  // and that caller's refresh() would sign the user out from under a
  // perfectly healthy session the first call just established. Sharing one
  // in-flight request fixes this.
  private refreshInFlight: Promise<string | null> | null = null;

  constructor(deps: SessionDeps) {
    this.origin = deps.origin;
    this.storage = deps.storage;
    // Same "Illegal invocation" hazard as app/shared/mcp-client.ts: a bare
    // `fetch` reference called as `this.fetchImpl(...)` below has the wrong
    // receiver in a real browser, so bind it to globalThis once here.
    this.fetchImpl = deps.fetchImpl ?? fetch.bind(globalThis);
    this.navigate = deps.navigate ?? ((url: string) => { globalThis.location.href = url; });
    this.cryptoImpl = deps.cryptoImpl ?? globalThis.crypto;

    this.clientId = `${deps.origin}/app/oauth-client.json`;
    this.redirectUri = `${deps.origin}/app/callback`;
    this.resource = `${deps.origin}/mcp`;
    this.mcpUrl = this.resource;
  }

  getAccessToken(): string | null {
    return this.accessToken;
  }

  hasRefreshToken(): boolean {
    return this.storage.getItem(REFRESH_TOKEN_KEY) !== null;
  }

  /** Starts the PKCE authorization-code flow: stores the verifier/state/returnTo, then navigates to /oauth/authorize. */
  async beginSignIn(returnTo = "/"): Promise<void> {
    const verifier = generateCodeVerifier(this.cryptoImpl);
    const challenge = await codeChallengeS256(verifier, this.cryptoImpl);
    const state = randomState(this.cryptoImpl);

    const pending: StoredPkce = { verifier, state, returnTo };
    this.storage.setItem(PKCE_KEY, JSON.stringify(pending));

    const url = new URL(`${this.origin}/oauth/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", this.redirectUri);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", state);
    url.searchParams.set("resource", this.resource);
    url.searchParams.set("scope", SCOPE);

    this.navigate(url.toString());
  }

  /** Completes the flow from the /app/callback URL: validates state/iss, exchanges the code, stores tokens. */
  async completeSignIn(callbackUrl: string): Promise<{ returnTo: string }> {
    const url = new URL(callbackUrl);
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const iss = url.searchParams.get("iss");

    const raw = this.storage.getItem(PKCE_KEY);
    const pending = raw ? JSON.parse(raw) : null;
    if (!isStoredPkce(pending)) {
      throw new Error("No sign-in attempt is pending.");
    }

    // RFC 9207: redirectWithIssuer always sets iss, but tolerate it being
    // absent (e.g. an older/other authorization server) and only reject a
    // mismatch.
    if (iss !== null && iss !== this.origin) {
      throw new Error(`Authorization response issuer mismatch: ${iss}`);
    }
    if (error) {
      throw new Error(`Authorization failed: ${error}`);
    }
    if (!code) {
      throw new Error("Authorization response is missing a code.");
    }
    if (state !== pending.state) {
      throw new Error("Authorization response state does not match the pending sign-in.");
    }

    const body = new URLSearchParams();
    body.set("grant_type", "authorization_code");
    body.set("code", code);
    body.set("code_verifier", pending.verifier);
    body.set("client_id", this.clientId);
    body.set("redirect_uri", this.redirectUri);
    body.set("resource", this.resource);

    const res = await this.fetchImpl(`${this.origin}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`Token exchange failed: HTTP ${res.status}`);
    }
    const token = (await res.json()) as TokenResponse;
    this.accessToken = token.access_token;
    this.storage.setItem(REFRESH_TOKEN_KEY, token.refresh_token);
    this.storage.removeItem(PKCE_KEY);

    return { returnTo: pending.returnTo };
  }

  /** Rotates the refresh token for a new access token. Clears both and returns null on any non-2xx (never loop on a rejected refresh).
   * Concurrent callers (e.g. multiple tool calls 401ing at once) share one
   * in-flight request rather than each redeeming the refresh token, which
   * only one of them could do successfully. */
  refresh(): Promise<string | null> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const attempt = this.doRefresh().finally(() => {
      this.refreshInFlight = null;
    });
    this.refreshInFlight = attempt;
    return attempt;
  }

  private async doRefresh(): Promise<string | null> {
    const refreshToken = this.storage.getItem(REFRESH_TOKEN_KEY);
    if (!refreshToken) return null;

    const body = new URLSearchParams();
    body.set("grant_type", "refresh_token");
    body.set("refresh_token", refreshToken);
    body.set("client_id", this.clientId);
    body.set("resource", this.resource);

    const res = await this.fetchImpl(`${this.origin}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!res.ok) {
      this.signOut();
      return null;
    }
    const token = (await res.json()) as TokenResponse;
    this.accessToken = token.access_token;
    this.storage.setItem(REFRESH_TOKEN_KEY, token.refresh_token);
    return this.accessToken;
  }

  signOut(): void {
    this.accessToken = null;
    this.storage.removeItem(REFRESH_TOKEN_KEY);
    this.storage.removeItem(PKCE_KEY);
  }
}
