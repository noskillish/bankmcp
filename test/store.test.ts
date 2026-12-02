import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PENDING_AUTH_TTL_MS, pendingAuthIsLive, Store } from "../src/store.ts";

const session = (id: string, uid: string, hash: string) => ({
  session_id: id,
  aspsp: { name: "Test Bank", country: "DK" },
  psu_type: "personal",
  access: { valid_until: "2027-01-01T00:00:00Z" },
  accounts: [{ uid, name: "Everyday", currency: "DKK", identification_hash: hash }],
});

test("re-consent replaces the account uid but keeps label and watches", () => {
  const dir = mkdtempSync(join(tmpdir(), "bank-"));
  const s = new Store(join(dir, "store.json"));
  s.addSession(session("s1", "u1", "h1"));
  s.update((d) => void (d.accounts["u1"]!.label = "Main"));
  s.putWatch({ id: "w1", account: "u1", rule: { type: "balance_below", amount: 100 }, created: "2026-01-01", active: true, seen: [] });

  s.addSession(session("s2", "u2", "h1"));
  assert.deepEqual(Object.keys(s.data.accounts), ["u2"]);
  assert.equal(s.data.accounts["u2"]!.label, "Main");
  assert.equal(s.data.watches["w1"]!.account, "u2");
  assert.deepEqual(Object.keys(s.data.sessions), ["s2"], "session without accounts is dropped");

  const reloaded = new Store(join(dir, "store.json"));
  assert.equal(reloaded.accounts().length, 1);
  assert.equal(reloaded.watches().length, 1);
});

test("pending auth is single use", () => {
  const s = new Store(join(mkdtempSync(join(tmpdir(), "bank-")), "store.json"));
  s.addPendingAuth({ state: "st", bank: { name: "B", country: "DK" }, started: new Date().toISOString() });
  assert.equal(s.takePendingAuth("st")?.bank.name, "B");
  assert.equal(s.takePendingAuth("st"), undefined);
});

test("a pending auth stops being live once it is past the ttl", () => {
  const at = (ms: number) => ({ state: "st", bank: { name: "B", country: "DK" }, started: new Date(Date.now() - ms).toISOString() });
  assert.equal(pendingAuthIsLive(at(0)), true);
  assert.equal(pendingAuthIsLive(at(PENDING_AUTH_TTL_MS - 60_000)), true);
  assert.equal(pendingAuthIsLive(at(PENDING_AUTH_TTL_MS + 60_000)), false);
});

test("starting a login sweeps expired pending auths but keeps live ones", () => {
  const s = new Store(join(mkdtempSync(join(tmpdir(), "bank-")), "store.json"));
  const started = (ms: number) => new Date(Date.now() - ms).toISOString();
  s.addPendingAuth({ state: "stale", bank: { name: "B", country: "DK" }, started: started(PENDING_AUTH_TTL_MS + 60_000) });
  s.addPendingAuth({ state: "recent", bank: { name: "B", country: "DK" }, started: started(60_000) });
  s.addPendingAuth({ state: "new", bank: { name: "B", country: "DK" }, started: started(0) });
  assert.deepEqual(Object.keys(s.data.pending_auth).sort(), ["new", "recent"]);
});

// --- Several processes sharing one state file ---

const pending = (state: string) => ({ state, bank: { name: "B", country: "DK" }, started: new Date().toISOString() });

test("a bank login started in one process is completed by the other, once", () => {
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const portOwner = new Store(path); // receives the bank redirect
  const assistant = new Store(path); // answers the assistant
  assistant.addPendingAuth(pending("st"));
  assert.equal(portOwner.takePendingAuth("st")?.bank.name, "B");
  assert.deepEqual(assistant.data.pending_auth, {}, "the process that started it no longer lists it as pending");
  assert.equal(assistant.takePendingAuth("st"), undefined, "and cannot spend it a second time");
  portOwner.addSession(session("s1", "u1", "h1"));
  assert.equal(assistant.accounts().length, 1, "the connected account shows up without a restart");
});

test("a write keeps what another process wrote since the last read", () => {
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const a = new Store(path);
  const b = new Store(path);
  a.addSession(session("s1", "u1", "h1"));
  b.putWatch({ id: "w1", account: "u1", rule: { type: "balance_below", amount: 100 }, created: "2026-01-01", active: true, seen: [] });
  a.update((d) => void (d.accounts["u1"]!.label = "Main"));
  const disk = new Store(path);
  assert.equal(disk.accounts()[0]?.label, "Main");
  assert.equal(disk.watches().length, 1);
  assert.equal(disk.sessions().length, 1);
});

test("an update inside an update is written once and loses nothing", () => {
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const s = new Store(path);
  s.update((d) => {
    d.pending_auth["outer"] = pending("outer");
    s.addPendingAuth(pending("inner"));
    assert.equal(Object.keys(s.data.pending_auth).length, 2, "a read inside the update sees its own changes");
  });
  assert.deepEqual(Object.keys(new Store(path).data.pending_auth).sort(), ["inner", "outer"]);
  assert.equal(existsSync(`${path}.lock`), false);
});

test("a state file that turns unreadable does not wipe the state in memory", () => {
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const s = new Store(path);
  s.addSession(session("s1", "u1", "h1"));
  writeFileSync(path, "{ not json");
  assert.equal(s.accounts().length, 1);
  rmSync(path);
  assert.equal(s.accounts().length, 1, "nor does a missing one");
  assert.throws(() => (writeFileSync(path, "[]"), new Store(path)), /not a JSON object/, "but a server does not start on one");
});

test("the state file stays private and no temporary files are left behind", () => {
  const dir = mkdtempSync(join(tmpdir(), "bank-"));
  const s = new Store(join(dir, "store.json"));
  s.addPendingAuth(pending("a"));
  s.addPendingAuth(pending("b"));
  assert.deepEqual(readdirSync(dir), ["store.json"]);
  if (process.platform !== "win32") assert.equal(statSync(join(dir, "store.json")).mode & 0o777, 0o600);
});

test("a lock left behind by a process that died is taken over", () => {
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const s = new Store(path);
  writeFileSync(`${path}.lock`, "");
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${path}.lock`, old, old);
  const started = Date.now();
  s.addPendingAuth(pending("st"));
  assert.ok(Date.now() - started < 1000, "without waiting for it");
  assert.equal(existsSync(`${path}.lock`), false);
  assert.equal(Object.keys(new Store(path).data.pending_auth).length, 1);
});

test("processes writing at the same moment do not lose each other's writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bank-"));
  const path = join(dir, "store.json");
  new Store(path).addPendingAuth(pending("seed"));
  const storeModule = pathToFileURL(join(import.meta.dirname, "../src/store.ts")).href;
  const script = `
    const { Store } = await import(${JSON.stringify(storeModule)});
    const [path, who] = process.argv.slice(-2);
    const s = new Store(path);
    for (let i = 0; i < 25; i += 1) s.addPendingAuth({ state: who + "-" + i, bank: { name: "B", country: "DK" }, started: new Date().toISOString() });
  `;
  const run = (who: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, "--", path, who], { env: { ...process.env, DATA_DIR: dir }, stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      child.stderr.on("data", (c) => (err += c));
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer ${who} failed: ${err}`))));
    });
  await Promise.all(["a", "b", "c", "d"].map(run));
  assert.equal(Object.keys(new Store(path).data.pending_auth).length, 101);
  assert.deepEqual(readdirSync(dir), ["store.json"]);
});

test("names that live on every object are not mistaken for stored records", () => {
  const s = new Store(join(mkdtempSync(join(tmpdir(), "bank-")), "store.json"));
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    assert.equal(s.takePendingAuth(name), undefined, `pending login ${name}`);
    assert.equal(s.account(name), undefined, `account ${name}`);
    assert.equal(s.session(name), undefined, `session ${name}`);
    assert.equal(s.deleteWatch(name), false, `watch ${name}`);
  }
});

test("a write refuses to replace a state file it cannot read, and carries on once the file is good again", () => {
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const s = new Store(path);
  s.addSession(session("s1", "u1", "h1"));
  const good = readFileSync(path, "utf8");
  writeFileSync(path, "{ not json");
  assert.throws(() => s.addPendingAuth(pending("st")), /cannot be read .* nothing was written/);
  assert.equal(readFileSync(path, "utf8"), "{ not json", "the file is left as it was found");
  assert.equal(existsSync(`${path}.lock`), false);
  assert.equal(s.accounts().length, 1, "reads carry on from memory meanwhile");
  writeFileSync(path, good);
  s.addPendingAuth(pending("st"));
  assert.equal(new Store(path).takePendingAuth("st")?.bank.name, "B");
});

test("a lock dated in the future is taken over like an old one", () => {
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const s = new Store(path);
  writeFileSync(`${path}.lock`, "");
  const ahead = new Date(Date.now() + 3_600_000);
  utimesSync(`${path}.lock`, ahead, ahead);
  const started = Date.now();
  s.addPendingAuth(pending("st"));
  assert.ok(Date.now() - started < 1000);
  assert.equal(existsSync(`${path}.lock`), false);
});

test("a write gives back only its own lock", () => {
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const s = new Store(path);
  s.update(() => {
    // Another process took the lock over while this one was writing.
    writeFileSync(`${path}.lock`, "4242 someone-else");
  });
  assert.equal(readFileSync(`${path}.lock`, "utf8"), "4242 someone-else");
});
