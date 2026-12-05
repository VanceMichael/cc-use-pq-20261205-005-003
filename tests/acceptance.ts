import assert from "node:assert/strict";
import { DAY, MINUTE } from "../src/shared/values.js";
import { addRate, closeDay, dock, END, harness, loan, register, START } from "./support.js";

async function accept() {
  const h = await harness();
  try {
    await register(h);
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
    console.log(JSON.stringify({
      借出: borrowed.id, 入柜: returned.receipt.id, 接收清单: issued.id,
      接收费: issued.total, 应付币种: issued.currency, 用户实付: result.billing.netPaid,
      库存与账本一致: report.valid,
    }));
  } finally {
    await h.close();
  }
}

await accept();
