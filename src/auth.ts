// A complete OAuth 2.1 authorization server with exactly one user: you.
// The MCP SDK provides discovery, dynamic client registration, PKCE checks
// and the token endpoint; this file supplies the storage behind them and a
// password login page. Tokens are stored hashed.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Response } from "express";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { InvalidGrantError, InvalidClientMetadataError, InvalidScopeError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { config } from "./config.ts";
import { maxAttestableBalance } from "./attestation.ts";
import { loginPage } from "./pages.ts";
export { loginPage, shell as page } from "./pages.ts";
import type { Store, StoreData, OAuthClient } from "./store.ts";

const ACCESS_TTL = 60 * 60; // 1 hour
const REFRESH_TTL = 90 * 24 * 60 * 60; // 90 days
const CODE_TTL = 10 * 60;
const LOGIN_TTL = 30 * 60;
const DONE_TTL = 30 * 60; // how long a used sign-in page is remembered, so a repeat submit gets a calm answer
// Wrong passwords. One address is locked out after IP_LIMIT; the whole server after GLOBAL_LIMIT from all addresses
// together. The address comes from X-Forwarded-For behind a proxy and can be faked when the server is reached directly,
// so the server-wide limit is what holds in that case. A failure counts for WINDOW seconds.
const IP_LIMIT = 5;
const GLOBAL_LIMIT = 20;
const WINDOW = 15 * 60;
const LOCKOUT = 15 * 60;

// --- Password ---

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export function verifyPassword(password: string): boolean {
  if (config.adminPasswordHash) {
    const [scheme, salt, expected] = config.adminPasswordHash.split("$");
    if (scheme !== "scrypt" || !salt || !expected) return false;
    const actual = scryptSync(password, Buffer.from(salt, "base64"), 64);
    const exp = Buffer.from(expected, "base64");
    return actual.length === exp.length && timingSafeEqual(actual, exp);
  }
  if (config.adminPassword) {
    const a = Buffer.from(password);
    const b = Buffer.from(config.adminPassword);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  return false;
}

export function redirectAllowed(uri: string): boolean {
  try {
    const host = new URL(uri).hostname.toLowerCase();
    return config.allowedRedirectHosts.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

// Scopes. A token with bank:attest and not bank:read sees only attest_account, for a third party the owner proves an
// account to. Any other token, including one that asked for no scope at all, gets every tool; the sign-in page says
// which of the two the owner is granting.
export const SCOPE_READ = "bank:read";
export const SCOPE_ATTEST = "bank:attest";
export const attestOnly = (scopes: string[]) => scopes.includes(SCOPE_ATTEST) && !scopes.includes(SCOPE_READ);

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);

// Authorization requests waiting for the password, keyed by a one-time id
// embedded in the login form. Memory only: they live ten minutes.
interface PendingLogin {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  expires: number;
  attempts: number;
}

export interface ClientSummary {
  client_id: string;
  name?: string;
  registered?: string;
  /** What its tokens allow: "all accounts", "attestation only", or "nothing" when it holds no live token. */
  access: "all accounts" | "attestation only" | "nothing";
  /** When its last live token runs out. */
  signed_in_until?: string;
}

/**
 * Every client that is registered or still holds a token, and what each can currently do. For the operator at the
 * command line. A registration can be dropped while its tokens live on (the server keeps the last twenty), so
 * token holders are listed whether or not they are still registered.
 */
export function listClients(store: Store, t = now()): ClientSummary[] {
  const d = store.data;
  const ids = new Set([...Object.keys(d.oauth.clients), ...Object.values(d.oauth.tokens).filter((x) => x.expires >= t).map((x) => x.client_id)]);
  return [...ids].map((id) => {
    const c = Object.hasOwn(d.oauth.clients, id) ? d.oauth.clients[id] : undefined;
    const live = Object.values(d.oauth.tokens).filter((x) => x.client_id === id && x.expires >= t);
    return {
      client_id: id,
      name: c ? c.client_name : "(registration removed)",
      registered: c?.client_id_issued_at ? new Date(c.client_id_issued_at * 1000).toISOString().slice(0, 10) : undefined,
      access: !live.length ? "nothing" : live.every((x) => attestOnly(x.scopes)) ? "attestation only" : "all accounts",
      signed_in_until: live.length ? new Date(Math.max(...live.map((x) => x.expires)) * 1000).toISOString().slice(0, 10) : undefined,
    };
  });
}

/**
 * Signs one client out for good: its tokens, any unspent authorization code and its registration are removed.
 * Everyone else stays signed in, which changing the password would not allow. A running server follows the state
 * file, so this takes effect on its next request. Returns false when nothing is stored under that id.
 */
export function revokeClient(store: Store, clientId: string): boolean {
  const known = (d: StoreData) =>
    Object.hasOwn(d.oauth.clients, clientId) || Object.values(d.oauth.tokens).some((v) => v.client_id === clientId) || Object.values(d.oauth.codes).some((v) => v.client_id === clientId);
  if (!known(store.data)) return false;
  return store.update((d) => {
    if (!known(d)) return false;
    delete d.oauth.clients[clientId];
    for (const [k, v] of Object.entries(d.oauth.tokens)) if (v.client_id === clientId) delete d.oauth.tokens[k];
    for (const [k, v] of Object.entries(d.oauth.codes)) if (v.client_id === clientId) delete d.oauth.codes[k];
    return true;
  });
}

export interface LoginEvent {
  ok: boolean;
  ip: string;
  clientName?: string;
  reason?: string;
}

export class SingleUserProvider implements OAuthServerProvider {
  private pendingLogins = new Map<string, PendingLogin>();
  private completedLogins = new Map<string, number>();
  private failures = new Map<string, { count: number; until: number; last: number }>();
  /** Times of recent wrong passwords from every address, newest last. */
  private recentFailures: number[] = [];
  private lockedUntil = 0;
  private store: Store;
  private onLogin?: (e: LoginEvent) => void;

  constructor(store: Store, opts: { onLogin?: (e: LoginEvent) => void } = {}) {
    this.store = store;
    this.onLogin = opts.onLogin;
  }

  /** Every token and pending code is dropped. Used when the admin password changes. */
  revokeAll(): void {
    this.pendingLogins.clear();
    this.completedLogins.clear();
    this.store.update((d) => {
      d.oauth.tokens = {};
      d.oauth.codes = {};
    });
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    const store = this.store;
    return {
      getClient(clientId) {
        // Own entries only: an id such as "constructor" must not find something on the object's prototype.
        const clients = store.data.oauth.clients;
        return Object.hasOwn(clients, clientId) ? (clients[clientId] as OAuthClientInformationFull) : undefined;
      },
      registerClient(client) {
        for (const uri of client.redirect_uris) {
          if (!redirectAllowed(uri)) throw new InvalidClientMetadataError(`redirect_uri host not allowed: ${new URL(uri).hostname}. Set ALLOWED_REDIRECT_HOSTS on the server to permit it.`);
        }
        // The SDK handler has already generated the id and, for confidential clients, the secret.
        const incoming = client as Partial<OAuthClient>;
        const full: OAuthClient = {
          ...(client as OAuthClient),
          client_id: incoming.client_id ?? randomBytes(16).toString("hex"),
          client_id_issued_at: incoming.client_id_issued_at ?? now(),
        };
        store.update((d) => {
          // Keep the store small: a connector re-registers when it is re-added. Registering needs no password,
          // so registrations nobody signed in with go first, oldest first. Otherwise anyone could register
          // twenty times and push the owner's own assistant out.
          const ids = Object.keys(d.oauth.clients);
          if (ids.length > 20) {
            const signedIn = new Set(Object.values(d.oauth.tokens).filter((t) => t.expires >= now()).map((t) => t.client_id));
            const order = [...ids.filter((id) => !signedIn.has(id)), ...ids.filter((id) => signedIn.has(id))];
            for (const id of order.slice(0, ids.length - 20)) delete d.oauth.clients[id];
          }
          d.oauth.clients[full.client_id] = full;
        });
        return full as OAuthClientInformationFull;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.sweep();
    const id = token();
    this.pendingLogins.set(id, { client, params, expires: now() + LOGIN_TTL, attempts: 0 });
    res.status(200).type("html").send(this.loginPageFor(id));
  }

  /** The sign-in page for a pending request, saying which access it grants. */
  loginPageFor(requestId: string, error?: string): string {
    const pending = this.pendingLogins.get(requestId);
    const scoped = attestOnly(pending?.params.scopes ?? []);
    return loginPage({
      requestId,
      error,
      clientName: pending?.client.client_name,
      returnTo: pending ? new URL(pending.params.redirectUri).hostname : undefined,
      attestOnly: scoped,
      balanceCeiling: scoped ? maxAttestableBalance() : undefined,
    });
  }

  /** Called by POST /login. Returns the redirect URL on success, or an error message. */
  completeLogin(requestId: string, password: string, ip: string): { redirect: string } | { done: true } | { error: string; requestId?: string } {
    this.sweep();
    if (this.lockedUntil > now()) {
      this.onLogin?.({ ok: false, ip, reason: "sign-in locked for every address" });
      return { error: "Too many attempts. Try again in a few minutes." };
    }
    const lock = this.failures.get(ip);
    if (lock && lock.until > now()) {
      this.onLogin?.({ ok: false, ip, reason: "locked out" });
      return { error: "Too many attempts. Try again in a few minutes." };
    }

    const pending = this.pendingLogins.get(requestId);
    // Browsers sometimes re-submit the form after the redirect (Safari on "back", a double click).
    // The sign-in already went through, so say so instead of reporting a failure.
    if (!pending && this.completedLogins.has(requestId)) return { done: true };
    if (!pending) return { error: "This sign-in page has expired or the server restarted. Go back to your assistant, click Connect again, and enter the password within 30 minutes." };

    if (!verifyPassword(password)) {
      pending.attempts += 1;
      const f = this.failures.get(ip) ?? { count: 0, until: 0, last: 0 };
      f.count += 1;
      f.last = now();
      if (f.count >= IP_LIMIT) f.until = now() + LOCKOUT;
      this.failures.set(ip, f);
      this.recentFailures.push(now());
      const lockAll = this.recentFailures.length >= GLOBAL_LIMIT;
      if (lockAll) this.lockedUntil = now() + LOCKOUT;
      if (pending.attempts >= 5) this.pendingLogins.delete(requestId);
      this.onLogin?.({ ok: false, ip, clientName: pending.client.client_name, reason: lockAll ? `wrong password; ${GLOBAL_LIMIT} in ${WINDOW / 60} minutes, sign-in locked for every address for ${LOCKOUT / 60} minutes` : "wrong password" });
      return { error: "Wrong password.", requestId: pending.attempts < 5 ? requestId : undefined };
    }

    this.pendingLogins.delete(requestId);
    this.completedLogins.set(requestId, now() + DONE_TTL);
    this.failures.delete(ip);
    this.recentFailures = [];
    this.onLogin?.({ ok: true, ip, clientName: pending.client.client_name });
    const code = token();
    this.store.update((d) => {
      for (const [c, v] of Object.entries(d.oauth.codes)) if (v.expires < now()) delete d.oauth.codes[c];
      d.oauth.codes[sha256(code)] = {
        client_id: pending.client.client_id,
        code_challenge: pending.params.codeChallenge,
        redirect_uri: pending.params.redirectUri,
        resource: pending.params.resource?.href,
        scopes: pending.params.scopes ?? [],
        expires: now() + CODE_TTL,
      };
    });
    const url = new URL(pending.params.redirectUri);
    url.searchParams.set("code", code);
    if (pending.params.state) url.searchParams.set("state", pending.params.state);
    return { redirect: url.href };
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const c = this.store.data.oauth.codes[sha256(authorizationCode)];
    if (!c || c.client_id !== client.client_id || c.expires < now()) throw new InvalidGrantError("Invalid or expired authorization code");
    return c.code_challenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string, _codeVerifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const key = sha256(authorizationCode);
    const c = this.store.data.oauth.codes[key];
    const fail = (why: string) => {
      console.log(`[bank ${new Date().toISOString()}] token exchange refused for ${client.client_name ?? client.client_id}: ${why}`);
      return new InvalidGrantError(why);
    };
    if (!c) throw fail("unknown authorization code");
    if (c.client_id !== client.client_id) throw fail("code belongs to another client");
    if (c.expires < now()) throw fail("authorization code expired");
    if (redirectUri && redirectUri !== c.redirect_uri) throw fail(`redirect_uri does not match (${redirectUri} vs ${c.redirect_uri})`);
    if (resource && c.resource && resource.href !== c.resource) throw fail(`resource does not match (${resource.href} vs ${c.resource})`);
    return this.store.update((d) => {
      // Checked again where it is spent: a code is good for one exchange, whoever else shares the state file.
      if (!d.oauth.codes[key]) throw fail("authorization code already used");
      delete d.oauth.codes[key];
      return this.issue(d.oauth.tokens, client.client_id, c.scopes, c.resource);
    });
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const key = sha256(refreshToken);
    const t = this.store.data.oauth.tokens[key];
    if (!t || t.kind !== "refresh" || t.client_id !== client.client_id) throw new InvalidGrantError("Invalid refresh token");
    if (t.expires < now()) throw new InvalidGrantError("Refresh token expired");
    if (resource && t.resource && resource.href !== t.resource) throw new InvalidGrantError("resource does not match");
    // A refresh may narrow what was granted, never widen it: an attestation-only token must not become a full one.
    if (scopes?.length && t.scopes.length && scopes.some((s) => !t.scopes.includes(s))) throw new InvalidScopeError("Requested scope was not granted");
    return this.store.update((d) => {
      // Rotation: the old refresh token is spent in the same write that issues the new pair, and only once.
      if (!d.oauth.tokens[key]) throw new InvalidGrantError("Invalid refresh token");
      delete d.oauth.tokens[key];
      return this.issue(d.oauth.tokens, client.client_id, scopes?.length ? scopes : t.scopes, t.resource);
    });
  }

  async verifyAccessToken(tokenValue: string): Promise<AuthInfo> {
    const t = this.store.data.oauth.tokens[sha256(tokenValue)];
    // InvalidTokenError is answered with 401, which tells the client to refresh or sign in again. Any other
    // error here becomes a 400, and a client whose token ran out or was revoked would not know to do either.
    if (!t || t.kind !== "access") throw new InvalidTokenError("Invalid access token");
    if (t.expires < now()) throw new InvalidTokenError("Access token expired");
    return { token: tokenValue, clientId: t.client_id, scopes: t.scopes, expiresAt: t.expires, resource: t.resource ? new URL(t.resource) : undefined };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = sha256(request.token);
    const t = this.store.data.oauth.tokens[key];
    if (t && t.client_id === client.client_id) this.store.update((d) => void delete d.oauth.tokens[key]);
  }

  private issue(tokens: Record<string, import("./store.ts").Token>, clientId: string, scopes: string[], resource?: string): OAuthTokens {
    for (const [k, v] of Object.entries(tokens)) if (v.expires < now()) delete tokens[k];
    const access = token();
    const refresh = token();
    tokens[sha256(access)] = { kind: "access", client_id: clientId, scopes, resource, expires: now() + ACCESS_TTL };
    tokens[sha256(refresh)] = { kind: "refresh", client_id: clientId, scopes, resource, expires: now() + REFRESH_TTL };
    return { access_token: access, token_type: "bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope: scopes.join(" ") || undefined };
  }

  private sweep() {
    const t = now();
    for (const [k, v] of this.pendingLogins) if (v.expires < t) this.pendingLogins.delete(k);
    for (const [k, v] of this.completedLogins) if (v < t) this.completedLogins.delete(k);
    // Locked addresses are forgotten when the lock ends; the others when their last failure is older than WINDOW.
    for (const [k, v] of this.failures) if (v.until ? v.until < t : v.last < t - WINDOW) this.failures.delete(k);
    while (this.recentFailures.length && this.recentFailures[0]! < t - WINDOW) this.recentFailures.shift();
  }
}
