import assert from "node:assert/strict";
import test from "node:test";
import { DAY, MINUTE } from "../src/shared/values.js";
import { addRate, closeDay, DAY_START, dock, END, harness, loan, register, START } from "./support.js";

test("先确认入柜和停费，补齐原时点汇率后才允许给接收方出单", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.ok("/v1/borrow", "gd-main", loan());
  const returned = await h.ok("/v1/return", "hk-main", dock());
  assert.equal(returned.slot.state, "quarantine");
  assert.equal(returned.accrual.fee, null);
  assert.equal(returned.invoice.charge.fee, 600);
  const url = `/v1/clearing?originId=alpha&hostId=beta&periodStart=${DAY_START}`;
  const waiting = await h.ok(url, "finance");
  assert.deepEqual(waiting.pendingRates, ["loan-1"]);
  assert.equal(waiting.totalOpen, 0);
  await h.reject("/v1/close-clearing", "finance", closeDay(), 409, "pending_rates");
  await h.ok("/v1/rates", "finance", {
    id: "tomorrow-rate", from: "HKD", to: "CNY", startsAt: START + DAY, endsAt: START + 2 * DAY,
    numerator: 5, denominator: 4,
  });
  await h.reject("/v1/convert-fee", "finance", { rentalId: "loan-1" }, 409, "rate_pending");
  await addRate(h);
  const converted = await h.ok("/v1/convert-fee", "finance", { rentalId: "loan-1" });
  assert.equal(converted.fee, 136);
  assert.equal(converted.rate.id, "rate-original");
  await h.reject("/v1/close-clearing", "finance", closeDay({ at: DAY_START + DAY - 1 }), 409, "clearing_period_open");
  const cleared = await h.ok("/v1/close-clearing", "finance", closeDay());
  assert.equal(cleared.total, 136);
  assert.equal(cleared.entries[0].returnId, "proof-1");
  assert.equal(cleared.entries[0].statementId, "clear-1");
  const inspected = await h.ok("/v1/statement?id=clear-1", "beta");
  assert.deepEqual(inspected.verification.issues, []);
  assert.equal(inspected.verification.computed, 136);
  await h.reject("/v1/ack-clearing", "alpha", { id: "clear-1", at: START + DAY }, 403, "forbidden");
  const ack = await h.ok("/v1/ack-clearing", "beta", { id: "clear-1", at: START + 2 * DAY });
  assert.equal(ack.acknowledgedAt, START + 2 * DAY);
  const settled = await h.ok(url, "finance");
  assert.equal(settled.totalOpen, 0);
  assert.equal(settled.statemented, 1);
});

test("迟录同日归还走增补清单，确认过的清单原归属不被重写", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h, { rate: true });
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/borrow", "gd-main", loan({ id: "loan-2", customerId: "another", deviceId: "power-2" }));
  await h.ok("/v1/return", "hk-main", dock());
  await h.ok("/v1/close-clearing", "finance", closeDay());
  await h.ok("/v1/ack-clearing", "beta", { id: "clear-1", at: START + DAY + 100 });
  await h.ok("/v1/return", "hk-main", dock({
    id: "proof-2", rentalId: "loan-2", deviceId: "power-2", slot: 2, receivedAt: END + 1,
  }));
  const additional = await h.ok("/v1/close-clearing", "finance", closeDay({ id: "clear-2", at: START + DAY + MINUTE }));
  const latestFirst = await h.ok("/v1/statement?id=clear-1", "alpha");
  assert.deepEqual(additional.entries.map((entry: { rentalId: string }) => entry.rentalId), ["loan-2"]);
  assert.deepEqual(latestFirst.entries.map((entry: { rentalId: string }) => entry.rentalId), ["loan-1"]);
  assert.equal(latestFirst.acknowledgedAt, START + DAY + 100);
  assert.equal(latestFirst.total, additional.total);
  await h.reject("/v1/close-clearing", "finance", closeDay({ id: "clear-3" }), 409, "nothing_to_clear");
});

test("营运日报将收款、退款日与异地归还日分开，退款不挪动接收费", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h, { rate: true });
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/return", "hk-main", dock());
  await h.ok("/v1/collection", "alpha", { rentalId: "loan-1", receipt: "payment-1", amount: 600, at: END + MINUTE });
  await h.ok("/v1/claims", "reader", {
    id: "issue-1", rentalId: "loan-1", customerId: "reader", category: "charge",
    at: END + DAY, description: "客服承诺补回一段租费",
  });
  await h.ok("/v1/resolve-claim", "alpha", {
    id: "issue-1", decision: "refund", at: END + DAY + MINUTE, amount: 200, resolution: "核对后退还差额",
  });
  const report = await h.ok(`/v1/operation-day?periodStart=${DAY_START}`, "alpha");
  const next = await h.ok(`/v1/operation-day?periodStart=${DAY_START + DAY}`, "alpha");
  const host = await h.ok(`/v1/operation-day?periodStart=${DAY_START}`, "beta");
  assert.equal(report.counter.net, 600);
  assert.equal(report.counter.collectedTotal.count, 1);
  assert.deepEqual(report.debits, [{ hostId: "beta", open: 136, sealed: 0, missingRate: [] }]);
  assert.equal(next.counter.net, -200);
  assert.equal(next.counter.refundTotal.count, 1);
  assert.equal(next.returns.length, 0);
  assert.equal(host.stations[0].hosted, 1);
  assert.equal(host.counter.net, 0);
});
