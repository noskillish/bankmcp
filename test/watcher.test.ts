import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "../src/watcher.ts";
import type { StoredAccount, Watch } from "../src/store.ts";

const account: StoredAccount = { uid: "u1", session_id: "s1", label: "Everyday", currency: "DKK", identification_hash: "h" };
const watch = (rule: Watch["rule"], extra: Partial<Watch> = {}): Watch => ({ id: "w", account: "u1", rule, created: "2026-09-01T00:00:00Z", active: true, seen: [], ...extra });
const tx = (id: string, amount: number, counterparty: string, date = "2026-09-05") => ({ id, date, amount, currency: "DKK", counterparty, status: "BOOK" });

test("balance_below fires once per 24h", () => {
  const w = watch({ type: "balance_below", amount: 1000 });
  assert.equal(evaluate(account, [w], 500, []).length, 1);
  assert.equal(evaluate(account, [w], 400, []).length, 0);
  assert.equal(evaluate(account, [w], 5000, []).length, 0);
});

test("large_debit fires once per transaction", () => {
  const w = watch({ type: "large_debit", amount: 5000 });
  const txs = [tx("a", -6000, "Dentist"), tx("b", -100, "Netto")];
  assert.equal(evaluate(account, [w], undefined, txs).length, 1);
  assert.equal(evaluate(account, [w], undefined, txs).length, 0);
  assert.equal(evaluate(account, [w], undefined, [...txs, tx("c", -9000, "Garage")]).length, 1);
});

test("credit_missing_by notifies on arrival and deactivates", () => {
  const w = watch({ type: "credit_missing_by", match: "acme", by_date: "2026-09-30" });
  assert.equal(evaluate(account, [w], undefined, [tx("old", 50000, "Acme Ltd", "2026-08-20")], "2026-09-06").length, 0, "credits before the watch was created do not count");
  assert.equal(w.active, true);
  const events = evaluate(account, [w], undefined, [tx("new", 50000, "ACME LTD")], "2026-09-06");
  assert.equal(events.length, 1);
  assert.match(events[0]!.text, /arrived/);
  assert.equal(w.active, false);
});

test("credit_missing_by fires on the deadline", () => {
  const w = watch({ type: "credit_missing_by", match: "acme", by_date: "2026-09-30" });
  assert.equal(evaluate(account, [w], undefined, [], "2026-09-29").length, 0);
  const events = evaluate(account, [w], undefined, [], "2026-09-30");
  assert.equal(events.length, 1);
  assert.match(events[0]!.text, /no payment/);
  assert.equal(w.active, false);
});

test("watch text with a number in it matches whole words", () => {
  const other = { ...tx("a", 500, "Other Co"), description: "Invoice 21044" };
  const right = { ...tx("b", 500, "Acme Ltd"), description: "Invoice 1044" };

  const missing = watch({ type: "credit_missing_by", match: "1044", by_date: "2026-09-30" });
  assert.equal(evaluate(account, [missing], undefined, [other], "2026-09-06").length, 0, "invoice 21044 is not invoice 1044");
  assert.equal(missing.active, true, "the watch keeps waiting");
  assert.equal(evaluate(account, [missing], undefined, [other, right], "2026-09-07").length, 1);
  assert.equal(missing.active, false);

  const credit = watch({ type: "credit_matching", match: "1044" });
  assert.equal(evaluate(account, [credit], undefined, [other, right]).length, 1);
});

test("watch text without a number matches inside longer words", () => {
  const missing = watch({ type: "credit_missing_by", match: "acme", by_date: "2026-09-30" });
  assert.equal(evaluate(account, [missing], undefined, [tx("a", 500, "ACMECORP ApS")], "2026-09-06").length, 1);
  assert.equal(missing.active, false);

  const salary = watch({ type: "credit_matching", match: " løn " });
  assert.equal(evaluate(account, [salary], undefined, [{ ...tx("b", 500, "Employer"), description: "Lønoverførsel" }]).length, 1);

  const blank = watch({ type: "credit_matching", match: " " });
  assert.equal(evaluate(account, [blank], undefined, [tx("c", 500, "Employer")]).length, 0);
});

test("credit_matching matches description too and respects min_amount", () => {
  const w = watch({ type: "credit_matching", match: "payout", min_amount: 1000 });
  const txs = [{ ...tx("a", 2500, "STRIPE PAYMENTS"), description: "Stripe payout" }, { ...tx("b", 50, "STRIPE PAYMENTS"), description: "Stripe refund" }];
  assert.equal(evaluate(account, [w], undefined, txs).length, 1);
});
