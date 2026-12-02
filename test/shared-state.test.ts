import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Two processes on one data directory: what one stores, the other must see, and neither may spend a
// single-use secret the other already spent.
const dir = mkdtempSync(join(tmpdir(), "bank-shared-"));
process.env.DATA_DIR = dir;
process.env.ADMIN_PASSWORD = "correct horse";
process.env.BASE_URL = "http://localhost:8080";
for (const k of ["EB_APP_ID", "EB_PRIVATE_KEY", "EB_PRIVATE_KEY_PATH", "ADMIN_PASSWORD_HASH", "DEFAULT_COUNTRY"]) delete process.env[k];
const { config, saveSettings } = await import("../src/config.ts");
const { SingleUserProvider } = await import("../src/auth.ts");
const { Store } = await import("../src/store.ts");

const settingsPath = join(dir, "settings.json");

test("setup finished by another process is seen without a restart", () => {
  assert.equal(config.appId, "");
  writeFileSync(settingsPath, JSON.stringify({ app_id: "11111111-2222-3333-4444-555555555555", country: "fr" }));
  assert.equal(config.appId, "11111111-2222-3333-4444-555555555555");
  assert.equal(config.country, "FR");
});

test("a settings file that turns unreadable never makes a configured server look unconfigured", () => {
  writeFileSync(settingsPath, "{ half a fi");
  assert.equal(config.appId, "11111111-2222-3333-4444-555555555555");
  writeFileSync(settingsPath, "null");
  assert.equal(config.appId, "11111111-2222-3333-4444-555555555555");
  rmSync(settingsPath);
  assert.equal(config.appId, "11111111-2222-3333-4444-555555555555");
});

test("saving a setting keeps what another process saved", () => {
  writeFileSync(settingsPath, JSON.stringify({ app_id: "99999999-2222-3333-4444-555555555555" }));
  saveSettings({ country: "SE" });
  assert.equal(config.appId, "99999999-2222-3333-4444-555555555555");
  assert.equal(config.country, "SE");
});

const fakeRes = () => {
  const out = { body: "" };
  const res = { status: () => res, type: () => res, send: (b: string) => ((out.body = b), res) };
  return { out, res: res as unknown as import("express").Response };
};

test("an authorization code and a refresh token are each good once, across processes", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const one = new SingleUserProvider(new Store(path));
  const two = new SingleUserProvider(new Store(path));
  const client = await one.clientsStore.registerClient!({ redirect_uris: ["https://claude.ai/cb"], client_name: "Claude", token_endpoint_auth_method: "none" });
  const { out, res } = fakeRes();
  await one.authorize(client, { codeChallenge: "c", redirectUri: "https://claude.ai/cb" }, res);
  const ok = one.completeLogin(/name="request" value="([^"]+)"/.exec(out.body)![1]!, "correct horse", "1.2.3.4");
  assert.ok("redirect" in ok);
  const code = new URL(ok.redirect).searchParams.get("code")!;

  assert.equal(await two.challengeForAuthorizationCode(client, code), "c", "the other process knows the code");
  const tokens = await two.exchangeAuthorizationCode(client, code);
  await assert.rejects(one.exchangeAuthorizationCode(client, code), /authorization code/);

  assert.equal((await one.verifyAccessToken(tokens.access_token)).clientId, client.client_id);
  const rotated = await one.exchangeRefreshToken(client, tokens.refresh_token!);
  await assert.rejects(two.exchangeRefreshToken(client, tokens.refresh_token!), /Invalid refresh token/);
  assert.equal((await two.verifyAccessToken(rotated.access_token)).clientId, client.client_id);
});

async function signIn(provider: InstanceType<typeof SingleUserProvider>, name: string, scopes: string[]) {
  const client = await provider.clientsStore.registerClient!({ redirect_uris: ["https://claude.ai/cb"], client_name: name, token_endpoint_auth_method: "none" });
  const { out, res } = fakeRes();
  await provider.authorize(client, { codeChallenge: "c", redirectUri: "https://claude.ai/cb", scopes }, res);
  const ok = provider.completeLogin(/name="request" value="([^"]+)"/.exec(out.body)![1]!, "correct horse", "1.2.3.4");
  assert.ok("redirect" in ok);
  return { client, tokens: await provider.exchangeAuthorizationCode(client, new URL(ok.redirect).searchParams.get("code")!) };
}

test("one client is signed out from the command line while the server runs; the others stay", async () => {
  const { listClients, revokeClient } = await import("../src/auth.ts");
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const server = new SingleUserProvider(new Store(path));
  const mine = await signIn(server, "Claude", ["bank:read"]);
  const verifier = await signIn(server, "Verifier", ["bank:attest"]);

  const cli = new Store(path); // another process
  assert.deepEqual(
    listClients(cli).map((c) => [c.name, c.access]),
    [["Claude", "all accounts"], ["Verifier", "attestation only"]],
  );
  assert.equal(revokeClient(cli, "no-such-client"), false);
  assert.equal(revokeClient(cli, "__proto__"), false);
  assert.equal(revokeClient(cli, verifier.client.client_id), true);

  await assert.rejects(server.verifyAccessToken(verifier.tokens.access_token), /Invalid access token/);
  await assert.rejects(server.exchangeRefreshToken(verifier.client, verifier.tokens.refresh_token!), /Invalid refresh token/);
  assert.equal(await server.clientsStore.getClient(verifier.client.client_id), undefined, "its registration is gone too");
  for (const name of ["constructor", "__proto__", "toString"]) assert.equal(await server.clientsStore.getClient(name), undefined, `client ${name}`);
  assert.equal((await server.verifyAccessToken(mine.tokens.access_token)).clientId, mine.client.client_id);
  assert.deepEqual(listClients(cli).map((c) => c.name), ["Claude"]);
});

test("a token that is unknown or has run out is refused as an invalid token, which a client answers by refreshing", async () => {
  const { InvalidTokenError } = await import("@modelcontextprotocol/sdk/server/auth/errors.js");
  const store = new Store(join(mkdtempSync(join(tmpdir(), "bank-")), "store.json"));
  const provider = new SingleUserProvider(store);
  const { tokens } = await signIn(provider, "Claude", ["bank:read"]);
  await assert.rejects(provider.verifyAccessToken("made-up"), InvalidTokenError);
  await assert.rejects(provider.verifyAccessToken(tokens.refresh_token!), InvalidTokenError, "a refresh token is not an access token");
  store.update((d) => void Object.values(d.oauth.tokens).forEach((t) => (t.expires = 1)));
  await assert.rejects(provider.verifyAccessToken(tokens.access_token), InvalidTokenError);
});

test("when two processes get past the first check together, the write itself lets only one spend the secret", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const storeOne = new Store(path);
  const one = new SingleUserProvider(storeOne);
  const two = new SingleUserProvider(new Store(path));
  const { client, tokens } = await signIn(one, "Claude", ["bank:read"]);
  const { out, res } = fakeRes();
  await one.authorize(client, { codeChallenge: "c", redirectUri: "https://claude.ai/cb" }, res);
  const ok = one.completeLogin(/name="request" value="([^"]+)"/.exec(out.body)![1]!, "correct horse", "1.2.3.4");
  assert.ok("redirect" in ok);
  const code = new URL(ok.redirect).searchParams.get("code")!;

  // `one` has read the secret and found it good; before its write starts, the other process spends it.
  const update = storeOne.update.bind(storeOne);
  const raceOnce = (spend: () => Promise<unknown>) => {
    storeOne.update = ((fn: Parameters<typeof update>[0]) => {
      storeOne.update = update;
      void spend(); // runs to its own write before returning
      return update(fn);
    }) as typeof storeOne.update;
  };
  raceOnce(() => two.exchangeAuthorizationCode(client, code));
  await assert.rejects(one.exchangeAuthorizationCode(client, code), /already used/);
  raceOnce(() => two.exchangeRefreshToken(client, tokens.refresh_token!));
  await assert.rejects(one.exchangeRefreshToken(client, tokens.refresh_token!), /Invalid refresh token/);
});

test("a client whose registration was dropped is still listed and can still be signed out", async () => {
  const { listClients, revokeClient } = await import("../src/auth.ts");
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const store = new Store(path);
  const provider = new SingleUserProvider(store);
  const { client, tokens } = await signIn(provider, "Verifier", ["bank:attest"]);
  store.update((d) => void delete d.oauth.clients[client.client_id]);
  assert.deepEqual(listClients(store).map((c) => [c.client_id, c.name, c.access]), [[client.client_id, "(registration removed)", "attestation only"]]);
  assert.equal(revokeClient(store, client.client_id), true);
  await assert.rejects(provider.verifyAccessToken(tokens.access_token), /Invalid access token/);
  assert.deepEqual(listClients(store), []);
  assert.equal(revokeClient(store, client.client_id), false);
});

test("registrations nobody signed in with are dropped before a signed-in client is", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "bank-")), "store.json");
  const provider = new SingleUserProvider(new Store(path));
  const mine = await signIn(provider, "Claude", ["bank:read"]);
  // Registering needs no password. Anyone can do this.
  for (let i = 0; i < 30; i += 1) await provider.clientsStore.registerClient!({ redirect_uris: ["https://claude.ai/cb"], client_name: `Stranger ${i}`, token_endpoint_auth_method: "none" });
  assert.equal((await provider.clientsStore.getClient(mine.client.client_id))?.client_name, "Claude");
  assert.ok((await provider.exchangeRefreshToken(mine.client, mine.tokens.refresh_token!)).access_token, "the owner's assistant can still refresh");
  assert.ok(Object.keys(new Store(path).data.oauth.clients).length <= 21);
});
