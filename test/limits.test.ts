import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BANKMCP_LOCAL = "1";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "bank-limits-"));
process.env.EB_APP_ID = "11111111-2222-3333-4444-555555555555";
process.env.EB_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const { createServer } = await import("../src/mcp.ts");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const server = createServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> };
  await client.close();
  return result.content[0]!.text;
}

const refs = (n: number) => Array.from({ length: n }, (_, i) => `acc-${i}`);

test("the largest call a tool declares still reaches it", async () => {
  // The handler runs and finds no such account: the arguments got through the size check.
  assert.match(await call("search_transactions", { query: "x", accounts: refs(100), from: "2026-01-01", to: "2026-02-01" }), /^No account "acc-0"/);
  assert.match(await call("create_watch", { account: "x", type: "credit_matching", match: "acme", min_amount: 5, note: "n" }), /^No account "x"/);
});

test("a call with more arguments than any tool takes is refused before the tool runs", async () => {
  assert.match(await call("search_transactions", { query: "x", accounts: refs(101) }), /-32602/);
  assert.match(await call("search_transactions", { query: "x", junk: refs(50_000) }), /more than the maximum of 105 elements/);
  assert.match(await call("get_balances", { account: "x", junk: { nested: refs(200) } }), /more than the maximum of 105 elements/);
});
