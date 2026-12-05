import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { DAY, MINUTE } from "../src/shared/values.js";
import { dock, END, harness, loan, register, START } from "./support.js";

const ticket = {
  id: "transfer-1", deviceId: "power-1", fromStation: "hk-main",
  fromSlot: 1, destination: "gd-spare", at: END + MINUTE,
};
const handover = { id: "transfer-1", deviceId: "power-1", at: END + 2 * MINUTE };
const arrival = { id: "transfer-1", deviceId: "power-1", at: END + 4 * MINUTE, slot: 1, conditionConfirmed: true };
const claimBody = {
  id: "case-1", rentalId: "loan-1", customerId: "reader", category: "charge", at: END + 2 * MINUTE,
  description: "用户指出柜机显示时长与收款有出入",
};

test("运输前后保管位置唯一，接回损坏设备仍要经归属方检验", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h, { rate: true });
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/return", "hk-main", dock({ damageReported: true }));
  const transfer = await h.ok("/v1/transfers", "alpha", ticket);
  assert.equal(transfer.status, "requested");
  const pending = await h.ok("/v1/transfer-inbox", "hk-main");
  assert.equal(pending.results[0].deviceId, "power-1");
  assert.equal((await h.ok("/v1/transfer-inbox", "gd-spare")).results.length, 0);
  await h.reject("/v1/receive-transfer", "gd-spare", arrival, 409, "transfer_not_in_transit");
  await h.reject("/v1/handover", "hk-main", { ...handover, deviceId: "power-2" }, 409, "handover_wrong_device");
  await h.reject("/v1/handover", "gd-main", handover, 403, "forbidden");
  const onRoad = await h.ok("/v1/handover", "hk-main", handover);
  assert.equal(onRoad.status, "transit");
  assert.equal((await h.ok("/v1/inventory?stationId=hk-main", "hk-main")).free, 3);
  const transitAudit = await h.ok("/v1/audit", "network");
  assert.equal(transitAudit.transit, 1);
  assert.equal(transitAudit.valid, true);
  assert.equal((await h.ok("/v1/transfer-inbox", "gd-spare")).results[0].status, "transit");
  await h.reject("/v1/cancel-transfer", "alpha", { id: ticket.id, note: "暂停清点" }, 409, "transfer_in_progress");

  const completed = await h.ok("/v1/receive-transfer", "gd-spare", arrival);
  assert.equal(completed.transfer.status, "received");
  assert.equal(completed.slot.state, "quarantine");
  const unseen = await h.ok("/v1/inventory?stationId=gd-spare", "gd-spare");
  assert.equal(unseen.available, 0);
  const verified = await h.ok("/v1/inspection", "gd-spare", {
    stationId: "gd-spare", slot: 1, passed: true, note: "设备已检修并通电",
  });
  assert.equal(verified.state, "ready");
  const second = await h.ok("/v1/borrow", "gd-spare", loan({ id: "loan-2", stationId: "gd-spare", at: END + 5 * MINUTE }));
  assert.equal(second.deviceId, "power-1");
  const invoice = await h.ok("/v1/rental?rentalId=loan-1", "reader");
  assert.equal(invoice.receipt.stationId, "hk-main");
  const audit = await h.ok("/v1/audit", "network");
  assert.equal(audit.valid, true);
  assert.equal(audit.transit, 0);
});

test("暂停接回与到岸运输保持原记录，重新开放后继续相同调回单", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/return", "hk-main", dock());
  await h.ok("/v1/transfers", "alpha", ticket);
  const cancelled = await h.ok("/v1/cancel-transfer", "alpha", { id: ticket.id, note: "取件日期改期" });
  assert.equal(cancelled.status, "cancelled");
  await h.reject("/v1/handover", "hk-main", handover, 409, "handover_state");
  const replacement = { ...ticket, id: "transfer-2" };
  await h.ok("/v1/transfers", "alpha", replacement);
  await h.ok("/v1/handover", "hk-main", { ...handover, id: replacement.id });
  await h.ok("/v1/station-mode", "gd-spare", { stationId: "gd-spare", mode: "closed" });
  await h.reject("/v1/receive-transfer", "gd-spare", {
    ...arrival, id: replacement.id,
  }, 409, "owner_station_unavailable", "delivery-2");
  assert.equal((await h.ok("/v1/audit", "network")).transit, 1);
  await h.restart();
  await h.ok("/v1/station-mode", "gd-spare", { stationId: "gd-spare", mode: "online" });
  const received = await h.ok("/v1/receive-transfer", "gd-spare", {
    ...arrival, id: replacement.id,
  }, "delivery-2");
  assert.equal(received.slot.state, "ready");
  assert.equal(received.transfer.id, replacement.id);
  assert.equal((await h.ok("/v1/audit", "network")).transit, 0);
});

test("未收款或超出可退金额的申诉结论回滚，已付部分只退一次", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h, { rate: true });
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/return", "hk-main", dock());
  await h.ok("/v1/claims", "reader", claimBody);
  await h.reject("/v1/claims", "reader", { ...claimBody, id: "case-2" }, 409, "claim_already_open");
  const request = { id: "case-1", decision: "refund", amount: 350, at: END + 3 * MINUTE, resolution: "核实计费争议" };
  await h.reject("/v1/resolve-claim", "alpha", request, 409, "refund_exceeds_balance");
  assert.equal((await h.ok("/v1/claim-worklist", "alpha")).results.length, 1);
  await h.reject("/v1/collection", "alpha", {
    rentalId: "loan-1", receipt: "pay", amount: 500, at: END + 100,
  }, 409, "collection_mismatch");
  await h.ok("/v1/collection", "alpha", { rentalId: "loan-1", receipt: "pay", amount: 600, at: END + 100 });
  await h.ok("/v1/resolve-claim", "alpha", request, "refund-1");
  await h.restart();
  const replay = await h.request("/v1/resolve-claim", "alpha", request, "refund-1");
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  const statement = await h.ok("/v1/rental?rentalId=loan-1", "reader");
  assert.equal(statement.billing.netPaid, 250);
  assert.equal(statement.billing.collected, 600);
  assert.equal(statement.billing.refunds.length, 1);
  assert.equal(statement.claims[0].decision, "refund");
  await h.ok("/v1/claims", "reader", { ...claimBody, id: "case-3", category: "condition", at: END + 4 * MINUTE });
  await h.reject("/v1/resolve-claim", "alpha", {
    ...request, id: "case-3", amount: 251, at: END + 5 * MINUTE,
  }, 409, "refund_exceeds_balance");
  const unresolved = await h.ok("/v1/claim-worklist", "alpha");
  assert.equal(unresolved.results[0].id, "case-3");
  assert.equal((await h.ok("/v1/audit", "finance")).valid, true);
});

test("运营方收到收款通知的重发，凭据与账单仍是一对一", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/borrow", "gd-main", loan({ id: "loan-2", customerId: "another", deviceId: "power-2" }));
  await h.ok("/v1/return", "hk-main", dock());
  await h.ok("/v1/return", "hk-main", dock({ rentalId: "loan-2", id: "proof-2", deviceId: "power-2", slot: 2 }));
  await h.reject("/v1/collection", "alpha", {
    rentalId: "loan-1", receipt: "receipt-1", amount: 600, at: END - 1,
  }, 409, "collection_time");
  const entry = { rentalId: "loan-1", receipt: "receipt-1", amount: 600, at: END + MINUTE };
  const collected = await h.ok("/v1/collection", "alpha", entry);
  const duplicate = await h.ok("/v1/collection", "alpha", { ...entry, at: END + 20 * MINUTE });
  assert.equal(collected.collectedAt, duplicate.collectedAt);
  assert.equal(duplicate.collected, 600);
  await h.reject("/v1/collection", "alpha", { ...entry, rentalId: "loan-2" }, 409, "receipt_reused");
  assert.equal((await h.ok("/v1/rental?rentalId=loan-2", "another")).billing.outstanding, 600);
});

test("稽核可指出设备账缺失，查账分页可从上一页顺序接续", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/return", "hk-main", dock());
  await h.ok("/v1/collection", "alpha", { rentalId: "loan-1", receipt: "paid", amount: 600, at: END + MINUTE });
  const first = await h.ok("/v1/activity?subject=loan-1&limit=2", "network");
  assert.equal(first.results.length, 2);
  assert.equal(first.results[0].operation, "/v1/borrow");
  assert.equal(first.results[1].operation, "/v1/return");
  const rest = await h.ok(`/v1/activity?subject=loan-1&after=${first.next}`, "network");
  assert.equal(rest.results.length, 1);
  assert.equal(rest.results[0].operation, "/v1/collection");
  assert.equal(rest.next, null);

  const offline = new DatabaseSync(h.filename);
  try {
    offline.prepare("UPDATE slots SET device_id=NULL,state='empty' WHERE device_id=?").run("power-1");
  } finally {
    offline.close();
  }
  const audit = await h.ok("/v1/audit", "finance");
  assert.deepEqual(audit.issues.map((issue: { category: string; subject: string }) =>
    [issue.category, issue.subject]), [["custody_count", "power-1"]]);
  assert.equal(audit.valid, false);
});

test("过期申诉拒绝进入待办，订单与运营数据需要对应身份", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  assert.equal((await h.request("/v1/audit")).status, 401);
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.reject("/v1/rental?rentalId=loan-1", "another", undefined, 403, "forbidden");
  await h.reject("/v1/return", "mo-main", dock(), 403, "forbidden");
  await h.ok("/v1/return", "hk-main", dock());
  await h.reject("/v1/collection", "beta", {
    rentalId: "loan-1", receipt: "wrong-operator", amount: 600, at: END + MINUTE,
  }, 403, "forbidden");
  await h.reject("/v1/claims", "reader", {
    ...claimBody, at: END + 30 * DAY,
  }, 409, "claim_window");
  await h.reject("/v1/claim-worklist", "reader", undefined, 403, "forbidden");
  assert.deepEqual((await h.ok("/v1/claim-worklist", "alpha")).results, []);
});
