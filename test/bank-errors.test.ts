import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A configured local server on a scratch directory, with Enable Banking replaced by a stub.
process.env.BANKMCP_LOCAL = "1";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "bank-errors-"));
process.env.EB_APP_ID = "11111111-2222-3333-4444-555555555555";
process.env.EB_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const { EnableBankingError, rateLimitMessage, sessionLost } = await import("../src/enablebanking.ts");
const { store } = await import("../src/store.ts");
const { createServer } = await import("../src/mcp.ts");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

type Reply = { status: number; body: unknown; headers?: Record<string, string> };
/** What the stub answers, by "METHOD /path-prefix". Every request made is recorded in `calls`. */
let replies: Record<string, Reply> = {};
let calls: string[] = [];
globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
  const key = `${init?.method ?? "GET"} ${new URL(String(input)).pathname}`;
  calls.push(key);
  const reply = Object.entries(replies).find(([prefix]) => key.startsWith(prefix))?.[1];
  if (!reply) throw new Error(`unexpected request ${key}`);
  return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), { status: reply.status, headers: reply.headers });
}) as typeof fetch;

const RATE_LIMIT = { code: 429, message: "Too many requests", error: "ASPSP_RATE_LIMIT_EXCEEDED", detail: "Access exceeding the consented multiplicity per day; the session is throttled" };
const BALANCES = { balances: [{ balance_type: "CLBD", balance_amount: { amount: "100.00", currency: "EUR" } }] };

function connect(status = "AUTHORIZED"): void {
  store().update((d) => {
    d.sessions = { s1: { id: "s1", bank: { name: "BBVA", country: "ES" }, psu_type: "personal", valid_until: "2027-06-01T00:00:00Z", created: "2026-12-01T00:00:00Z", status } };
    d.accounts = { u1: { uid: "u1", session_id: "s1", name: "Everyday", currency: "EUR", identification_hash: "h1" } };
    d.watches = {};
  });
  calls = [];
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const server = createServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  await client.close();
  return { text: result.content[0]!.text, isError: result.isError === true };
}

test("a rate limit is told apart from a lost consent, whatever its text says", () => {
  const coded = new EnableBankingError(429, JSON.stringify(RATE_LIMIT), "3600");
  assert.equal(coded.rateLimited, true);
  assert.equal(coded.consentGone, false);
  assert.equal(coded.retryAfterSeconds, 3600);
  assert.equal(coded.summary, "429 ASPSP_RATE_LIMIT_EXCEEDED");
  const plain = new EnableBankingError(429, "session consent expired revoked");
  assert.equal(plain.rateLimited, true);
  assert.equal(plain.consentGone, false);
  // Some banks report their limit under another status; the code decides.
  assert.equal(new EnableBankingError(400, JSON.stringify(RATE_LIMIT)).rateLimited, true);
});

test("only Enable Banking's own codes say a session is over", () => {
  for (const code of ["EXPIRED_SESSION", "CLOSED_SESSION", "REVOKED_SESSION", "SESSION_DOES_NOT_EXIST"]) assert.equal(new EnableBankingError(401, JSON.stringify({ error: code })).consentGone, true, code);
  assert.equal(new EnableBankingError(403, "the session has no consent for this").consentGone, false);
  assert.equal(new EnableBankingError(401, "").consentGone, false);
  assert.equal(new EnableBankingError(500, JSON.stringify({ error: "ASPSP_ERROR" })).consentGone, false);
  assert.equal(new EnableBankingError(400, "null").code, undefined);
});

test("the rate-limit message says when to come back and never to reconnect", () => {
  const at = Date.parse("2026-12-02T10:00:00Z");
  assert.match(rateLimitMessage("BBVA", new EnableBankingError(429, "", "7200"), at), /do not run start_consent\. Try again after 2026-12-02T12:00Z/);
  assert.match(rateLimitMessage("BBVA", new EnableBankingError(429, "")), /until tomorrow/);
});

test("a consent is lost only when the session's own status says so", async () => {
  const refused = new EnableBankingError(403, "the session is not allowed to do this");
  replies = { "GET /sessions/": { status: 200, body: { status: "AUTHORIZED" } } };
  assert.equal(await sessionLost("s1", refused), undefined);
  replies = { "GET /sessions/": { status: 200, body: { status: "REVOKED" } } };
  assert.equal(await sessionLost("s1", refused), "REVOKED");
  replies = { "GET /sessions/": { status: 404, body: "not found" } };
  assert.equal(await sessionLost("s1", refused), "EXPIRED");
  // The status cannot be had: believe the code of the failed call, and nothing less.
  replies = { "GET /sessions/": { status: 500, body: "down" } };
  assert.equal(await sessionLost("s1", refused), undefined);
  assert.equal(await sessionLost("s1", new EnableBankingError(401, JSON.stringify({ error: "EXPIRED_SESSION" }))), "EXPIRED");
  // Never a lost consent, and not worth a request: rate limits, outages, an application that is not active.
  calls = [];
  replies = {};
  assert.equal(await sessionLost("s1", new EnableBankingError(429, "consent")), undefined);
  assert.equal(await sessionLost("s1", new EnableBankingError(503, "session")), undefined);
  assert.equal(await sessionLost("s1", new EnableBankingError(403, "Application is not active")), undefined);
  assert.deepEqual(calls, []);
});

test("a rate-limited read leaves the consent alone and says so", async () => {
  connect();
  replies = { "GET /accounts/u1/balances": { status: 429, body: RATE_LIMIT, headers: { "Retry-After": "600" } } };
  const result = await call("get_balances", { account: "u1" });
  assert.equal(result.isError, true);
  assert.match(result.text, /^BBVA refused the request because too many were made \(429 ASPSP_RATE_LIMIT_EXCEEDED\)\. The consent is still valid: do not run start_consent\. Try again after /);
  assert.doesNotMatch(result.text, /multiplicity/, "the bank's own text is not passed on");
  assert.equal(store().data.sessions["s1"]!.status, "AUTHORIZED");
  assert.deepEqual(calls, ["GET /accounts/u1/balances"]);

  const listed = JSON.parse((await call("list_accounts", { include_balances: true })).text) as { accounts: Array<{ balance_error?: string }> };
  assert.match(listed.accounts[0]!.balance_error!, /consent is still valid/);

  // Reading across accounts reports the limit per account instead of failing the whole call.
  replies = { "GET /accounts/u1/transactions": { status: 429, body: RATE_LIMIT } };
  const searched = JSON.parse((await call("search_transactions", { query: "acme" })).text) as { checked: Array<{ complete: boolean; error?: string }> };
  assert.equal(searched.checked[0]!.complete, false);
  assert.match(searched.checked[0]!.error!, /consent is still valid/);
  assert.equal(store().data.sessions["s1"]!.status, "AUTHORIZED");
});

test("a consent that is really over is marked and the owner is sent to reconnect", async () => {
  connect();
  replies = { "GET /accounts/u1/balances": { status: 401, body: { error: "EXPIRED_SESSION", message: "Session expired" } }, "GET /sessions/s1": { status: 200, body: { status: "EXPIRED" } } };
  const result = await call("get_balances", { account: "u1" });
  assert.match(result.text, /The bank consent for BBVA is no longer valid \(401 EXPIRED_SESSION, session EXPIRED\)\. Run start_consent/);
  assert.equal(store().data.sessions["s1"]!.status, "EXPIRED");
});

test("a refusal while the session is still authorized is reported as it is, not as a lost consent", async () => {
  connect();
  replies = { "GET /accounts/u1/balances": { status: 403, body: "the consent of this session does not cover balances" }, "GET /sessions/s1": { status: 200, body: { status: "AUTHORIZED" } } };
  const result = await call("get_balances", { account: "u1" });
  assert.equal(result.isError, true);
  assert.match(result.text, /^Enable Banking returned 403/);
  assert.equal(store().data.sessions["s1"]!.status, "AUTHORIZED");
});

test("a read that works clears an EXPIRED mark left by an earlier version", async () => {
  connect("EXPIRED");
  replies = { "GET /accounts/u1/balances": { status: 200, body: BALANCES } };
  assert.equal(JSON.parse((await call("get_balances", { account: "u1" })).text).booked, 100);
  assert.equal(store().data.sessions["s1"]!.status, "AUTHORIZED");
});

test("disconnect_bank forgets a bank only when its consent is ended at Enable Banking", async () => {
  connect();
  replies = { "DELETE /sessions/s1": { status: 429, body: RATE_LIMIT } };
  assert.equal((await call("disconnect_bank", { session_id: "s1" })).isError, true);
  assert.equal(store().sessions().length, 1, "rate limited: the consent is still live there, so it stays on record here");

  replies = { "DELETE /sessions/s1": { status: 403, body: "no" }, "GET /sessions/s1": { status: 200, body: { status: "AUTHORIZED" } } };
  assert.equal((await call("disconnect_bank", { session_id: "s1" })).isError, true);
  assert.equal(store().sessions().length, 1);

  replies = { "DELETE /sessions/s1": { status: 422, body: { error: "CLOSED_SESSION" } }, "GET /sessions/s1": { status: 200, body: { status: "CLOSED" } } };
  assert.deepEqual(JSON.parse((await call("disconnect_bank", { session_id: "s1" })).text), { ok: true });
  assert.equal(store().sessions().length, 0);
  assert.equal(store().accounts().length, 0);

  connect();
  replies = { "DELETE /sessions/s1": { status: 200, body: {} } };
  assert.deepEqual(JSON.parse((await call("disconnect_bank", { session_id: "s1" })).text), { ok: true });
  assert.equal(store().sessions().length, 0);
});
