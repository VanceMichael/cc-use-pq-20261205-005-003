import assert from "node:assert/strict";
import test from "node:test";
import { DAY, MINUTE } from "../src/shared/values.js";
import { calculateCharge } from "../src/finance/charges.js";
import type { Tariff } from "../src/finance/charges.js";
import { dock, END, harness, loan, register, START } from "./support.js";

test("借出窗口的版本继续约束跨区归还，归还方变更不影响借方账单", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h, { rate: true });
  const quote = await h.ok(`/v1/estimate?stationId=gd-main&at=${START}&durationMinutes=65`, "reader");
  assert.equal(quote.estimate.fee, 600);
  assert.equal(quote.tariff.id, "initial-tariff");
  assert.ok(quote.possibleReturnStations.some((item: { stationId: string }) => item.stationId === "hk-main"));
  const issued = await h.ok("/v1/borrow", "gd-main", loan());
  assert.equal(issued.deviceId, "power-1");
  assert.equal(issued.tariff.id, "initial-tariff");
  assert.equal(issued.promises[0].id, "hk-standard");
  const afterBorrow = await h.ok("/v1/inventory?stationId=gd-main", "gd-main");
  assert.equal(afterBorrow.slots[0].state, "empty");
  assert.equal(afterBorrow.available, 1);
  const received = await h.ok("/v1/return", "hk-main", dock());
  assert.equal(received.receipt.receivedAt, END);
  assert.equal(received.receipt.agreement.id, "hk-standard");
  assert.equal(received.invoice.charge.fee, 600);
  assert.equal(received.invoice.charge.currency, "CNY");
  assert.equal(received.accrual.fee, 136);
  assert.equal(received.accrual.sourceFee, 151);
  const options = await h.ok(`/v1/return-options?rentalId=loan-1&at=${END}`, "reader");
  assert.deepEqual(options, []);
});

test("归还被拒后可使用同一请求标记补正，库存与账单随有效凭证一次变更", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.reject("/v1/return", "hk-main", dock({ deviceId: "power-2" }), 409, "wrong_device", "return-try");
  await h.reject("/v1/return", "hk-main", dock({ receivedAt: START - 1 }), 409, "return_before_borrow", "return-try");
  const before = await h.ok("/v1/rental?rentalId=loan-1", "reader");
  assert.equal(before.receipt, null);
  assert.equal(before.billing, null);
  const vacant = await h.ok("/v1/inventory?stationId=hk-main", "hk-main");
  assert.equal(vacant.free, 3);
  const real = await h.request("/v1/return", "hk-main", dock(), "return-try");
  assert.equal(real.status, 201);
  assert.equal(real.body.replayed, false);
  const replayed = await h.request("/v1/return", "hk-main", dock(), "return-try");
  assert.equal(replayed.status, 200);
  assert.equal(replayed.body.replayed, true);
  assert.deepEqual(real.body.data, replayed.body.data);
  await h.reject("/v1/return", "hk-main", dock({ slot: 2 }), 409, "idempotency_conflict", "return-try");
  await h.reject("/v1/return", "hk-main", dock({ id: "different-proof" }), 409, "already_returned");
  const activity = await h.ok("/v1/activity?subject=loan-1", "network");
  assert.deepEqual(activity.results.map((item: { operation: string }) => item.operation), ["/v1/borrow", "/v1/return"]);
});

test("设备和客户并发借出各只有一条有效状态，选中的空槽只释放一次", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  const attempts = await Promise.all([
    h.request("/v1/borrow", "gd-main", loan()),
    h.request("/v1/borrow", "gd-main", loan({ id: "loan-2", customerId: "another" })),
  ]);
  assert.deepEqual(attempts.map(item => item.status).sort(), [201, 409]);
  const winner = attempts.find(item => item.status === 201)!.body.data;
  await h.reject("/v1/borrow", "gd-main", loan({
    id: "another-loan", deviceId: "power-2", customerId: winner.customerId,
  }), 409, "customer_has_open_rental");
  assert.equal((await h.ok("/v1/inventory?stationId=gd-main", "gd-main")).available, 1);
  assert.equal((await h.ok("/v1/audit", "network")).openRentals, 1);
});

test("协议到期后新订单没有旧承诺，使用窗口上界不得继续归还到接收方", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.ok("/v1/borrow", "gd-main", loan());
  const later = await h.ok("/v1/borrow", "gd-main", loan({
    id: "loan-2", customerId: "another", deviceId: "power-2", at: START + 50 * MINUTE,
  }));
  assert.equal(later.tariff.id, "later-tariff");
  assert.deepEqual(later.promises, []);
  await h.reject("/v1/return", "hk-main", dock({ receivedAt: START + 2 * DAY }), 409, "route_honor_ended");
  await h.reject("/v1/return", "hk-main", dock({
    rentalId: "loan-2", id: "proof-2", deviceId: "power-2",
  }), 409, "route_not_promised");
  const home = await h.ok("/v1/return", "gd-spare", dock({ stationId: "gd-spare", receivedAt: START + 2 * DAY }));
  assert.equal(home.receipt.agreement, null);
  assert.equal(home.accrual, null);
  assert.equal(home.invoice.charge.fee, 1800);
});

test("关柜拒收，恢复为仅接收后可接收原订单，已接收槽位不能覆盖", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h, { remoteSlots: 1 });
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/borrow", "gd-main", loan({ id: "loan-2", customerId: "another", deviceId: "power-2" }));
  await h.ok("/v1/station-mode", "hk-main", { stationId: "hk-main", mode: "closed" });
  const blocked = await h.ok(`/v1/return-options?rentalId=loan-1&at=${END}`, "reader");
  assert.equal(blocked.some((x: { stationId: string }) => x.stationId === "hk-main"), false);
  await h.reject("/v1/return", "hk-main", dock(), 409, "return_unavailable");
  await h.ok("/v1/station-mode", "hk-main", { stationId: "hk-main", mode: "return_only" });
  const accepted = await h.ok("/v1/return", "hk-main", dock());
  assert.equal(accepted.slot.state, "quarantine");
  await h.reject("/v1/return", "hk-main", dock({
    id: "proof-2", rentalId: "loan-2", deviceId: "power-2",
  }), 409, "slot_occupied");
  await h.reject("/v1/borrow", "hk-main", loan({
    id: "loan-3", stationId: "hk-main", deviceId: undefined, customerId: "reader",
  }), 409, "borrow_unavailable");
  const inventory = await h.ok("/v1/inventory?stationId=hk-main", "hk-main");
  assert.equal(inventory.free, 0);
  assert.equal(inventory.slots[0].deviceId, "power-1");
});

test("分段计费在免费边界、下一阶和跨日总封顶保持整数金额", () => {
  const term: Tariff = {
    id: "t", operatorId: "alpha", currency: "CNY", startsAt: 0, endsAt: START,
    graceMinutes: 5, stepMinutes: 30, stepFee: 300, dailyCap: 1000, totalCap: 1800,
  };
  assert.equal(calculateCharge(term, START, START).fee, 0);
  assert.equal(calculateCharge(term, START, START + 5 * MINUTE).slices.length, 0);
  assert.equal(calculateCharge(term, START, START + 5 * MINUTE + 1).fee, 300);
  assert.equal(calculateCharge(term, START, START + 35 * MINUTE).fee, 300);
  assert.equal(calculateCharge(term, START, START + 35 * MINUTE + 1).fee, 600);
  const closed = calculateCharge(term, START, START + 2 * DAY + 5 * MINUTE);
  assert.equal(closed.fee, 1800);
  assert.equal(closed.ceilingApplied, true);
  assert.deepEqual(closed.slices.map(slice => slice.charged), [1000, 800]);
  assert.throws(() => calculateCharge(term, START, START - 1), /早于借出/);
});

test("同一借出窗口的版本拒绝重叠，相邻时间窗允许不同规则", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.reject("/v1/agreements", "network", {
    id: "overlap", origin: "alpha", host: "beta", hostRegion: "HK",
    effectiveAt: START + MINUTE, endsAt: START + DAY, honorUntil: START + DAY, hostFee: 100,
  }, 409, "agreement_overlap");
  const adjacent = await h.ok("/v1/agreements", "network", {
    id: "adjacent", origin: "alpha", host: "beta", hostRegion: "HK",
    effectiveAt: START + 50 * MINUTE, endsAt: START + DAY, honorUntil: START + DAY, hostFee: 100,
  });
  assert.equal(adjacent.id, "adjacent");
  const issued = await h.ok("/v1/borrow", "gd-main", loan({ at: START + 50 * MINUTE }));
  assert.equal(issued.promises.length, 1);
  assert.equal(issued.promises[0].id, "adjacent");
});

test("长借单同时给出压缩后的每日金额依据和安全的订单总额", () => {
  const term: Tariff = {
    id: "long", operatorId: "alpha", currency: "CNY", startsAt: 0, endsAt: START,
    graceMinutes: 0, stepMinutes: 240, stepFee: 20, dailyCap: 100, totalCap: 90_000,
  };
  const duration = 370 * DAY + 1;
  const result = calculateCharge(term, START, START + duration);
  assert.equal(result.slices.length, 366);
  assert.equal(result.longTail?.fullDays, 4);
  assert.equal(result.longTail?.tailSteps, 1);
  assert.equal(result.longTail?.fullDayBeforeCap, 120);
  assert.equal(result.longTail?.fullDayCharge, 100);
  assert.equal(result.longTail?.aggregateCharged, 420);
  assert.equal(result.fee, 37_020);
  assert.equal(result.ceilingApplied, true);
});
