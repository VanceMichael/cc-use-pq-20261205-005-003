import assert from "node:assert/strict";
import { DAY, MINUTE } from "../src/shared/values.js";
import { addRate, arrival, closeDay, dock, END, harness, loan, register, resume, START, suspend } from "./support.js";

async function accept() {
  const h = await harness();
  try {
    await register(h, { devices: 3 });
    const borrowed = await h.ok("/v1/borrow", "gd-main", loan(), "borrow-order");
    assert.equal(borrowed.tariff.id, "initial-tariff");
    const returned = await h.ok("/v1/return", "hk-main", dock(), "roaming-return");
    assert.equal(returned.invoice.charge.fee, 600);
    assert.equal(returned.accrual.fee, null);
    assert.equal(returned.slot.state, "quarantine");
    await h.reject("/v1/close-clearing", "finance", closeDay(), 409, "pending_rates", "daily-clearing");
    await h.restart();
    await addRate(h);
    await h.ok("/v1/convert-fee", "finance", { rentalId: "loan-1" });
    const issued = await h.ok("/v1/close-clearing", "finance", closeDay(), "daily-clearing");
    assert.equal(issued.total, 136);
    assert.equal(issued.entries[0].returnId, returned.receipt.id);
    await h.ok("/v1/ack-clearing", "beta", { id: issued.id, at: START + 2 * DAY });
    await h.ok("/v1/collection", "alpha", { rentalId: "loan-1", receipt: "collect-1", amount: 600, at: END + 100 });
    await h.ok("/v1/claims", "reader", {
      id: "complaint", rentalId: "loan-1", customerId: "reader", category: "charge",
      at: END + MINUTE, description: "柜台核对的停费时间与显示有差别",
    });
    await h.ok("/v1/resolve-claim", "alpha", {
      id: "complaint", decision: "refund", amount: 100, at: END + 2 * MINUTE, resolution: "确认补退",
    });
    const result = await h.ok("/v1/rental?rentalId=loan-1", "reader");
    const report = await h.ok("/v1/audit", "finance");
    assert.equal(result.billing.netPaid, 500);
    assert.equal(report.valid, true);

    const secondBorrow = await h.ok("/v1/borrow", "gd-main", loan({
      id: "loan-9", customerId: "another", deviceId: "power-2", at: START + MINUTE,
    }));
    assert.equal(secondBorrow.tariff.id, "initial-tariff");
    assert.deepEqual(secondBorrow.promises.map((item: { id: string }) => item.id), ["hk-standard", "mo-standard"]);
    await h.ok("/v1/direction-suspensions", "network", suspend({ id: "sus-9", startsAt: START + 20 * MINUTE }), "suspend-9");
    const optionsDuringSuspension = await h.ok(
      `/v1/return-options?rentalId=loan-9&at=${START + 25 * MINUTE}`, "another");
    assert.equal(optionsDuringSuspension.some((item: { stationId: string }) => item.stationId === "hk-main"), false);
    await h.reject("/v1/return", "hk-main", dock({
      id: "proof-9", rentalId: "loan-9", deviceId: "power-2", receivedAt: START + 30 * MINUTE,
    }), 409, "direction_suspended");
    const evidence = await h.ok("/v1/arrivals", "hk-main", arrival({
      id: "arrive-9", rentalId: "loan-9", arrivedAt: START + 30 * MINUTE,
    }), "arrive-9");
    assert.equal(evidence.suspensionId, "sus-9");
    const alternative = await h.ok("/v1/return", "mo-main", {
      id: "proof-mo-9", rentalId: "loan-9", deviceId: "power-2", stationId: "mo-main",
      slot: 1, receivedAt: START + 65 * MINUTE, damageReported: false,
    }, "alt-return-9");
    assert.equal(alternative.receipt.stationId, "mo-main");
    assert.equal(alternative.invoice.originalCharge.fee, 600);
    assert.equal(alternative.invoice.charge.fee, 300);
    assert.equal(alternative.invoice.waiver.waivedFee, 300);
    assert.equal(alternative.invoice.waiver.waivedMs, 35 * MINUTE);
    assert.equal(alternative.invoice.waiver.arrivalReportId, "arrive-9");
    await h.restart();
    await h.ok("/v1/resume-suspension", "network", resume({
      id: "sus-9", resumeAt: START + 200 * MINUTE,
    }), "resume-9");
    const frozen = await h.ok("/v1/rental?rentalId=loan-9", "another");
    assert.equal(frozen.billing.waiver.resumedAt, null);
    assert.equal(frozen.billing.charge.fee, 300);
    assert.equal(frozen.arrivals[0].suspensionId, "sus-9");
    const finalAudit = await h.ok("/v1/audit", "network");
    assert.equal(finalAudit.valid, true);
    console.log(JSON.stringify({
      借出: borrowed.id, 入柜: returned.receipt.id, 接收清单: issued.id,
      接收费: issued.total, 应付币种: issued.currency, 用户实付: result.billing.netPaid,
      替代归还: alternative.receipt.stationId, 原价: alternative.invoice.originalCharge.fee,
      实际计费: alternative.invoice.charge.fee, 减费毫秒: alternative.invoice.waiver.waivedMs,
      库存与账本一致: finalAudit.valid,
    }));
  } finally {
    await h.close();
  }
}

await accept();
