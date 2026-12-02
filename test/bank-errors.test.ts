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
process.env.ATTESTATION_ENABLED = "1";
process.env.ATTESTATION_MAX_BALANCE = "1000";
process.env.NOTIFY_WEBHOOK_URL = "";
const { EnableBankingError, rateLimitMessage, sessionLost } = await import("../src/enablebanking.ts");
const { store } = await import("../src/store.ts");
const { createServer } = await import("../src/mcp.ts");
const { runWatches } = await import("../src/watcher.ts");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

type Reply = { status: number; body: unknown; headers?: Record<string, string> };
/** What the stub answers, by "METHOD /path-prefix": a reply, or a function that does something first. Every request made is recorded in `calls`. */
let replies: Record<string, Reply | (() => Reply)> = {};
let calls: string[] = [];
globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
  const key = `${init?.method ?? "GET"} ${new URL(String(input)).pathname}`;
  calls.push(key);
  const found = Object.entries(replies).find(([prefix]) => key.startsWith(prefix))?.[1];
  if (!found) throw new Error(`unexpected request ${key}`);
  const reply = typeof found === "function" ? found() : found;
  return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), { status: reply.status, headers: reply.headers });
}) as typeof fetch;

const RATE_LIMIT = { code: 429, message: "Too many requests", error: "ASPSP_RATE_LIMIT_EXCEEDED", detail: "Access exceeding the consented multiplicity per day; the session is throttled" };
const BALANCES = { balances: [{ balance_type: "CLBD", balance_amount: { amount: "100.00", currency: "EUR" } }] };

function connect(status = "AUTHORIZED"): void {
  store().update((d) => {
    d.sessions = { s1: { id: "s1", bank: { name: "BBVA", country: "ES" }, psu_type: "personal", valid_until: "2027-06-01T00:00:00Z", created: "2026-12-01T00:00:00Z", status } };
    d.accounts = { u1: { uid: "u1", session_id: "s1", name: "Everyday", iban: "ES9121000418450200051332", currency: "EUR", identification_hash: "h1" } };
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

test("a refusal while the session is still authorized is not called a lost consent, and the bank's words stay out", async () => {
  connect();
  replies = { "GET /accounts/u1/balances": { status: 403, body: { error: "ASPSP_ERROR", detail: "the consent of this session does not cover balances" } }, "GET /sessions/s1": { status: 200, body: { status: "AUTHORIZED" } } };
  const result = await call("get_balances", { account: "u1" });
  assert.equal(result.isError, true);
  assert.match(result.text, /^BBVA refused the request \(403 ASPSP_ERROR\), although Enable Banking still lists the consent as valid\. Try again later\./);
  assert.doesNotMatch(result.text, /does not cover/);
  assert.equal(store().data.sessions["s1"]!.status, "AUTHORIZED");

  // Anything else, such as a date range the bank does not accept, is passed on as before: the owner needs it.
  replies = { "GET /accounts/u1/balances": { status: 422, body: { error: "WRONG_REQUEST_PARAMETERS", message: "nope" } }, "GET /sessions/s1": { status: 200, body: { status: "AUTHORIZED" } } };
  assert.match((await call("get_balances", { account: "u1" })).text, /^Enable Banking returned 422: .*WRONG_REQUEST_PARAMETERS/);
});

test("a Retry-After that is not a plain, sane number of seconds is ignored", () => {
  for (const header of ["99999999999999", " ", "0x10", "-5", "1.5", "Wed, 21 Oct 2026 07:28:00 GMT", "604801"]) {
    const err = new EnableBankingError(429, "", header);
    assert.equal(err.retryAfterSeconds, undefined, header);
    assert.match(rateLimitMessage("BBVA", err), /until tomorrow/);
  }
  assert.equal(new EnableBankingError(429, "", "0").retryAfterSeconds, 0);
  assert.equal(new EnableBankingError(429, "", "604800").retryAfterSeconds, 604800);
});

test("a third party asking for an attestation learns that the bank could not be read, and nothing more", async () => {
  const ask = () => call("attest_account", { iban: "ES91 2100 0418 4502 0005 1332", nonce: "nonce-12345678", min_balance: 50 });
  const generic = /^The account's bank could not be read just now, so no threshold can be attested\. Try again later\.$/;
  connect();
  replies = { "GET /accounts/u1/balances": { status: 429, body: RATE_LIMIT } };
  assert.match((await ask()).text, generic);
  replies = { "GET /accounts/u1/balances": { status: 401, body: { error: "EXPIRED_SESSION" } }, "GET /sessions/s1": { status: 200, body: { status: "EXPIRED" } } };
  assert.match((await ask()).text, generic);
  connect();
  replies = { "GET /accounts/u1/balances": { status: 422, body: { error: "ASPSP_ERROR", detail: "Estimado cliente, su cuenta 0200051332 ..." } }, "GET /sessions/s1": { status: 200, body: { status: "AUTHORIZED" } } };
  assert.match((await ask()).text, generic);
  replies = { "GET /accounts/u1/balances": { status: 403, body: "Application is not active" } };
  assert.match((await ask()).text, generic);
  replies = { "GET /accounts/u1/balances": { status: 200, body: BALANCES } };
  assert.equal(JSON.parse((await ask()).text).claims.sufficient, true);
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

// --- Watches that change while their account is being checked ---

const watch = (id: string, over: Record<string, unknown> = {}) => ({ id, account: "u1", rule: { type: "balance_below" as const, amount: 500 }, created: "2026-12-01T00:00:00Z", active: true, seen: [], ...over });

test("a new consent that lands during a check keeps the watch on the new account", async () => {
  connect();
  store().putWatch(watch("w1"));
  replies = {
    "GET /accounts/u1/balances": () => {
      // The owner finishes a bank login while the watcher waits for the bank: same account, new uid.
      store().addSession({ session_id: "s2", aspsp: { name: "BBVA", country: "ES" }, psu_type: "personal", access: { valid_until: "2027-06-01T00:00:00Z" }, accounts: [{ uid: "u2", name: "Everyday", currency: "EUR", identification_hash: "h1" }] });
      return { status: 200, body: BALANCES };
    },
  };
  const run = await runWatches({ force: true });
  assert.deepEqual(run.errors, []);
  assert.equal(run.events.length, 1, "the check that was under way still reports");
  assert.equal(store().data.watches["w1"]!.account, "u2", "and the watch stays where the new consent put it");
  assert.ok(store().data.watches["w1"]!.last_triggered);
});

test("a watch deleted during a check stays deleted and does not fire", async () => {
  connect();
  store().putWatch(watch("w1"));
  replies = { "GET /accounts/u1/balances": () => (store().deleteWatch("w1"), { status: 200, body: BALANCES }) };
  const run = await runWatches({ force: true });
  assert.equal(run.events.length, 0);
  assert.deepEqual(store().watches(), []);
});

test("two checks of the same account at once report a transaction once", async () => {
  connect();
  store().putWatch(watch("w1", { rule: { type: "large_debit", amount: 50 } }));
  const today = new Date().toISOString().slice(0, 10);
  replies = { "GET /accounts/u1/transactions": { status: 200, body: { transactions: [{ entry_reference: "t1", transaction_amount: { amount: "80.00", currency: "EUR" }, credit_debit_indicator: "DBIT", status: "BOOK", booking_date: today, creditor: { name: "Garage" } }] } } };
  const [first, second] = await Promise.all([runWatches({ force: true }), runWatches({ force: true })]);
  assert.equal(first.events.length + second.events.length, 1);
  assert.deepEqual(store().data.watches["w1"]!.seen, ["t1"]);
});

test("a failed check is reported by status and code, without the bank's words", async () => {
  connect();
  store().putWatch(watch("w1"));
  replies = { "GET /accounts/u1/balances": { status: 422, body: { error: "ASPSP_ERROR", detail: "Estimado cliente ..." } }, "GET /sessions/s1": { status: 200, body: { status: "AUTHORIZED" } } };
  const run = await runWatches({ force: true });
  assert.deepEqual(run.errors, ["Everyday: Enable Banking returned 422 ASPSP_ERROR"]);
});
