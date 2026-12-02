// The only state this server keeps: bank sessions and account ids, watches,
// and the OAuth clients/tokens for the MCP connector. One JSON file, written
// atomically. Transactions and balances are never stored.
//
// More than one process can share the file: a desktop client may start the
// local server twice, and the CLI runs beside a hosted server. So the file is
// the truth and memory is a copy of it. Every read checks whether the file
// changed, and every write happens under a lock file, starting from what is on
// disk at that moment.
import { chownSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { config } from "./config.ts";

export interface StoredSession {
  id: string;
  bank: { name: string; country: string };
  psu_type: string;
  valid_until: string;
  created: string;
  /** Last status reported by Enable Banking, if we have checked. */
  status?: string;
  expiry_notified?: boolean;
}

export interface StoredAccount {
  uid: string;
  session_id: string;
  name?: string;
  product?: string;
  iban?: string;
  other_id?: string;
  currency: string;
  cash_account_type?: string;
  identification_hash: string;
  /** Your own name for the account, e.g. "Joint expenses". */
  label?: string;
  last_polled?: string;
}

export interface PendingAuth {
  state: string;
  bank: { name: string; country: string };
  started: string;
}

/** How long a started-but-unfinished bank login stays interesting. */
export const PENDING_AUTH_TTL_MS = 60 * 60 * 1000;

/** True while a pending authorization is recent enough to still be completed. */
export const pendingAuthIsLive = (p: PendingAuth, now = Date.now()): boolean => Date.parse(p.started) >= now - PENDING_AUTH_TTL_MS;

export type WatchRule =
  | { type: "balance_below"; amount: number }
  | { type: "balance_above"; amount: number }
  | { type: "large_debit"; amount: number }
  | { type: "credit_matching"; match: string; min_amount?: number }
  | { type: "debit_matching"; match: string; min_amount?: number }
  | { type: "credit_missing_by"; match: string; by_date: string; min_amount?: number };

export interface Watch {
  id: string;
  account: string;
  rule: WatchRule;
  note?: string;
  /** Written by versions before 0.1.14 and ignored since: notifications only go to NOTIFY_WEBHOOK_URL. */
  webhook_url?: string;
  created: string;
  active: boolean;
  last_checked?: string;
  last_triggered?: string;
  /** Transaction ids already reported, so a match notifies once. */
  seen: string[];
}

export interface OAuthClient {
  client_id: string;
  client_secret?: string;
  client_id_issued_at?: number;
  client_secret_expires_at?: number;
  redirect_uris: string[];
  client_name?: string;
  token_endpoint_auth_method?: string;
  grant_types?: string[];
  response_types?: string[];
  scope?: string;
  [key: string]: unknown;
}

export interface AuthCode {
  client_id: string;
  code_challenge: string;
  redirect_uri: string;
  resource?: string;
  scopes: string[];
  expires: number;
}

export interface Token {
  client_id: string;
  scopes: string[];
  expires: number;
  resource?: string;
  /** For refresh tokens: nothing extra. For access tokens: nothing extra. */
  kind: "access" | "refresh";
}

export interface StoreData {
  version: 1;
  sessions: Record<string, StoredSession>;
  accounts: Record<string, StoredAccount>;
  pending_auth: Record<string, PendingAuth>;
  watches: Record<string, Watch>;
  oauth: {
    clients: Record<string, OAuthClient>;
    codes: Record<string, AuthCode>;
    /** Keyed by sha256 of the token value. */
    tokens: Record<string, Token>;
    /** Fingerprint of the admin password the tokens were issued under. */
    password_fingerprint?: string;
  };
}

const empty = (): StoreData => ({
  version: 1,
  sessions: {},
  accounts: {},
  pending_auth: {},
  watches: {},
  oauth: { clients: {}, codes: {}, tokens: {} },
});

/** How long a write waits for another process to finish its own. Their writes take milliseconds. */
const LOCK_WAIT_MS = 2000;
/** A lock file older than this was left behind by a process that died while writing. */
const LOCK_STALE_MS = 10_000;

const sleep = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Identifies one version of the file. Every write replaces the file, so a new version has a new time and inode. */
function stampOf(path: string): string | undefined {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.mtimeNs}:${s.ctimeNs}:${s.size}:${s.ino}`;
  } catch {
    return undefined;
  }
}

function parse(text: string): StoreData {
  const parsed = JSON.parse(text) as Partial<StoreData> | null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a JSON object");
  return { ...empty(), ...parsed, oauth: { ...empty().oauth, ...(parsed.oauth ?? {}) } };
}

/**
 * Takes the lock file, waiting for another writer. Returns false when it could not be taken in time or the
 * directory cannot be written; the write then goes ahead without it, which is what every write did before.
 */
function acquire(lock: string): boolean {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(dirname(lock), { recursive: true });
      closeSync(openSync(lock, "wx", 0o600));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    if (Date.now() >= deadline) return false;
    try {
      if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
        rmSync(lock, { force: true });
        continue;
      }
    } catch {
      continue; // released between the two calls
    }
    sleep(15);
  }
}

/** A command run as root beside the server (docker exec) must not leave a state file the server's own user cannot open. */
function keepOwner(tmp: string, target: string): void {
  if (process.getuid?.() !== 0) return;
  try {
    const { uid, gid } = statSync(target);
    if (uid !== 0) chownSync(tmp, uid, gid);
  } catch {
    // no earlier file: nothing to match
  }
}

export class Store {
  readonly path: string;
  private current: StoreData;
  /** The version of the file that `current` mirrors. */
  private stamp: string | undefined;
  /** Above zero while this process holds the lock file. */
  private depth = 0;

  constructor(path = join(config.dataDir, "bank.json")) {
    this.path = path;
    this.current = empty();
    // Earlier versions named the file openbank.json or openbanking.json.
    for (const old of ["openbanking.json", "openbank.json"]) {
      const legacy = join(dirname(path), old);
      if (!existsSync(path) && existsSync(legacy)) renameSync(legacy, path);
    }
    if (existsSync(path)) {
      // A state file that cannot be read stops the start. Carrying on with empty state would overwrite it.
      this.stamp = stampOf(path);
      this.current = parse(readFileSync(path, "utf8"));
    }
  }

  /** The state, as the file has it now. */
  get data(): StoreData {
    this.refresh();
    return this.current;
  }

  /** Picks up what another process wrote. A missing or unreadable file changes nothing: memory is kept. */
  private refresh(always = false): void {
    // Inside an update the callback's own changes are not on disk yet; reloading would throw them away.
    if (this.depth > (always ? 1 : 0)) return;
    const stamp = stampOf(this.path);
    if (stamp === undefined || (!always && stamp === this.stamp)) return;
    try {
      this.current = parse(readFileSync(this.path, "utf8"));
    } catch (err) {
      if (stamp !== this.stamp) console.error(`[bank] cannot read state file ${this.path}, keeping the state in memory: ${(err as Error).message}`);
    }
    this.stamp = stamp;
  }

  save(): void {
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(tmp, JSON.stringify(this.current, null, 2), { mode: 0o600 });
      keepOwner(tmp, this.path);
      renameSync(tmp, this.path);
      this.stamp = stampOf(this.path);
    } catch (err) {
      rmSync(tmp, { force: true });
      console.error(`[bank] cannot write state file ${this.path}: ${(err as Error).message}`);
      throw err;
    }
  }

  /** Mutate under a callback and persist once. The callback sees the state as it is on disk, not as it was read earlier. */
  update<T>(fn: (d: StoreData) => T): T {
    const locked = this.depth === 0 && acquire(`${this.path}.lock`);
    this.depth += 1;
    try {
      this.refresh(true);
      const result = fn(this.current);
      // An update inside an update is written once, by the outer one.
      if (this.depth === 1) this.save();
      return result;
    } finally {
      this.depth -= 1;
      if (locked) rmSync(`${this.path}.lock`, { force: true });
    }
  }

  // --- Sessions & accounts ---

  addSession(session: { session_id: string; aspsp: { name: string; country: string }; psu_type: string; access: { valid_until: string }; accounts: Array<{ uid: string; name?: string; product?: string; currency: string; cash_account_type?: string; identification_hash: string; account_id?: { iban?: string; other?: { identification?: string } } }> }): void {
    this.update((d) => {
      d.sessions[session.session_id] = {
        id: session.session_id,
        bank: { name: session.aspsp.name, country: session.aspsp.country },
        psu_type: session.psu_type,
        valid_until: session.access.valid_until,
        created: new Date().toISOString(),
        status: "AUTHORIZED",
      };
      for (const a of session.accounts) {
        // A re-consent returns the same account under a new uid; carry the
        // label and watches over and drop the stale entry.
        const previous = Object.values(d.accounts).find((x) => x.identification_hash === a.identification_hash && x.uid !== a.uid);
        if (previous) {
          for (const w of Object.values(d.watches)) if (w.account === previous.uid) w.account = a.uid;
          delete d.accounts[previous.uid];
        }
        d.accounts[a.uid] = {
          uid: a.uid,
          session_id: session.session_id,
          name: a.name,
          product: a.product,
          iban: a.account_id?.iban,
          other_id: a.account_id?.other?.identification,
          currency: a.currency,
          cash_account_type: a.cash_account_type,
          identification_hash: a.identification_hash,
          label: previous?.label,
          last_polled: previous?.last_polled,
        };
      }
      // Sessions that no longer own any account are dead weight.
      for (const s of Object.values(d.sessions)) {
        if (s.id !== session.session_id && !Object.values(d.accounts).some((a) => a.session_id === s.id)) delete d.sessions[s.id];
      }
    });
  }

  removeSession(sessionId: string): void {
    this.update((d) => {
      delete d.sessions[sessionId];
      for (const a of Object.values(d.accounts)) if (a.session_id === sessionId) delete d.accounts[a.uid];
    });
  }

  accounts(): StoredAccount[] {
    return Object.values(this.data.accounts);
  }

  // Lookups by a name that came from outside only find the store's own entries: "constructor" or "__proto__"
  // must not find something on the object's prototype and pass for a record.
  account(uid: string): StoredAccount | undefined {
    const accounts = this.data.accounts;
    return Object.hasOwn(accounts, uid) ? accounts[uid] : undefined;
  }

  session(id: string): StoredSession | undefined {
    const sessions = this.data.sessions;
    return Object.hasOwn(sessions, id) ? sessions[id] : undefined;
  }

  sessions(): StoredSession[] {
    return Object.values(this.data.sessions);
  }

  // --- Pending bank authorizations ---

  addPendingAuth(p: PendingAuth): void {
    this.update((d) => {
      for (const [k, v] of Object.entries(d.pending_auth)) if (!pendingAuthIsLive(v)) delete d.pending_auth[k];
      d.pending_auth[p.state] = p;
    });
  }

  takePendingAuth(state: string): PendingAuth | undefined {
    // Looked up before anything is written: the bank redirect is open to anyone, and a made-up state must not
    // cost a write of the state file.
    if (!Object.hasOwn(this.data.pending_auth, state)) return undefined;
    return this.update((d) => {
      if (!Object.hasOwn(d.pending_auth, state)) return undefined;
      const p = d.pending_auth[state];
      delete d.pending_auth[state];
      return p;
    });
  }

  // --- Watches ---

  watches(): Watch[] {
    return Object.values(this.data.watches);
  }

  putWatch(w: Watch): void {
    this.update((d) => {
      d.watches[w.id] = w;
    });
  }

  deleteWatch(id: string): boolean {
    return this.update((d) => {
      const had = Object.hasOwn(d.watches, id);
      delete d.watches[id];
      return had;
    });
  }
}

let shared: Store | undefined;
export function store(): Store {
  return (shared ??= new Store());
}
