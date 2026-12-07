import assert from "node:assert/strict";
import test from "node:test";
import { DAY, MINUTE } from "../src/shared/values.js";
import { arrival, dock, DAY_START, END, harness, loan, register, resume, START, suspend } from "./support.js";

test("暂停期间新借单不再承诺该方向，旧借单保留签发时承诺并在入柜时被拦截", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h, { devices: 3 });
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/direction-suspensions", "network", suspend());

  const later = await h.ok("/v1/borrow", "gd-main", loan({
    id: "loan-2", customerId: "another", deviceId: "power-2", at: START + 25 * MINUTE,
  }));
  assert.deepEqual(later.promises.map((item: { id: string }) => item.id), ["mo-standard"]);
  const estimate = await h.ok(`/v1/estimate?stationId=gd-main&at=${START + 25 * MINUTE}`, "reader");
  assert.equal(estimate.possibleReturnStations.some((item: { stationId: string }) => item.stationId === "hk-main"), false);
  assert.ok(estimate.possibleReturnStations.some((item: { stationId: string }) => item.stationId === "mo-main"));

  const options = await h.ok(`/v1/return-options?rentalId=loan-1&at=${START + 30 * MINUTE}`, "reader");
  assert.equal(options.some((item: { stationId: string }) => item.stationId === "hk-main"), false);
  const blocked = await h.reject("/v1/return", "hk-main", dock({ receivedAt: START + 30 * MINUTE }), 409, "direction_suspended");
  assert.equal(blocked.details.suspensionId, "sus-1");

  const recorded = await h.ok("/v1/arrivals", "hk-main", arrival());
  assert.equal(recorded.suspensionId, "sus-1");
  const view = await h.ok("/v1/rental?rentalId=loan-1", "reader");
  assert.equal(view.arrivals[0].id, "arrive-1");
  assert.equal(view.billing, null);
});

test("拒收到场后到仍有资格和容量的替代点入柜，按到场/恢复/入柜先后核减等待时间", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/direction-suspensions", "network", suspend());
  await h.ok("/v1/arrivals", "hk-main", arrival());
  await h.reject("/v1/arrivals", "hk-main", arrival(), 409, "arrival_duplicate");

  const returned = await h.ok("/v1/return", "mo-main", dock({
    id: "proof-mo", stationId: "mo-main", slot: 1, receivedAt: START + 65 * MINUTE,
  }));
  assert.equal(returned.receipt.agreement.id, "mo-standard");
  const invoice = returned.invoice;
  assert.equal(invoice.originalCharge.fee, 600);
  assert.equal(invoice.charge.fee, 300);
  assert.equal(invoice.waiver.waivedFee, 300);
  assert.equal(invoice.waiver.arrivalReportId, "arrive-1");
  assert.equal(invoice.waiver.rejectedStationId, "hk-main");
  assert.equal(invoice.waiver.waivedMs, 35 * MINUTE);
  assert.deepEqual(invoice.waiver.billedSegments.map((item: { durationMs: number }) => item.durationMs),
    [30 * MINUTE]);
  assert.equal(invoice.waiver.waivedSegment.start, START + 30 * MINUTE);
  assert.equal(invoice.waiver.waivedSegment.end, START + 65 * MINUTE);

  const detail = await h.ok("/v1/rental?rentalId=loan-1", "reader");
  assert.equal(detail.billing.charge.fee, 300);
  assert.equal(detail.billing.outstanding, 300);
  assert.equal(detail.receipt.stationId, "mo-main");
  assert.equal(detail.arrivals.length, 1);
  assert.equal((await h.ok("/v1/audit", "finance")).valid, true);
});

test("原柜先恢复后入柜时只核减到场至恢复的时间，恢复后的继续使用按原价", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/direction-suspensions", "network", suspend());
  await h.ok("/v1/arrivals", "hk-main", arrival());
  await h.ok("/v1/resume-suspension", "network", resume());
  const restored = await h.ok(`/v1/return-options?rentalId=loan-1&at=${START + 205 * MINUTE}`, "reader");
  assert.ok(restored.some((item: { stationId: string }) => item.stationId === "hk-main"));

  const returned = await h.ok("/v1/return", "hk-main", dock({ receivedAt: START + 230 * MINUTE }));
  const waiver = returned.invoice.waiver;
  assert.equal(waiver.resumedAt, START + 200 * MINUTE);
  assert.equal(waiver.effectiveEnd, START + 200 * MINUTE);
  assert.equal(waiver.waivedMs, 170 * MINUTE);
  assert.deepEqual(waiver.billedSegments.map((item: { durationMs: number }) => item.durationMs),
    [30 * MINUTE, 30 * MINUTE]);
  assert.equal(returned.invoice.originalCharge.fee, 1000);
  assert.equal(returned.invoice.charge.fee, 600);
  assert.equal(returned.invoice.waiver.waivedFee, 400);
  assert.equal(returned.accrual.hostId, "beta");
  assert.equal((await h.ok("/v1/audit", "finance")).valid, true);
});

test("补录暂停解除不回写已签发账单与已出单接收清单，只改变之后的事实", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h, { rate: true });
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/direction-suspensions", "network", suspend());
  await h.ok("/v1/arrivals", "hk-main", arrival());
  const returned = await h.ok("/v1/return", "mo-main", dock({
    id: "proof-mo", stationId: "mo-main", slot: 1, receivedAt: START + 65 * MINUTE,
  }));
  assert.equal(returned.invoice.waiver.resumedAt, null);
  assert.equal(returned.invoice.charge.fee, 300);
  await h.ok("/v1/rates", "finance", {
    id: "rate-mo", from: "MOP", to: "CNY", startsAt: START, endsAt: START + DAY,
    numerator: 9, denominator: 10,
  });
  await h.ok("/v1/convert-fee", "finance", { rentalId: "loan-1" });
  await h.ok("/v1/close-clearing", "finance", {
    id: "clear-mo", originId: "alpha", hostId: "gamma", periodStart: DAY_START, at: START + DAY,
  });
  const beforeStatement = await h.ok("/v1/statement?id=clear-mo", "gamma");
  assert.deepEqual(beforeStatement.verification.issues, []);

  await h.restart();
  await h.ok("/v1/resume-suspension", "network", resume());
  const invoice = await h.ok("/v1/rental?rentalId=loan-1", "reader");
  assert.equal(invoice.billing.charge.fee, 300);
  assert.equal(invoice.billing.waiver.resumedAt, null);
  assert.equal(invoice.billing.waiver.waivedFee, 300);
  const afterStatement = await h.ok("/v1/statement?id=clear-mo", "gamma");
  assert.deepEqual(afterStatement.verification.issues, []);
  assert.equal(afterStatement.total, beforeStatement.total);
  assert.equal(afterStatement.entries[0].hostId, "gamma");
  const activity = await h.ok("/v1/activity?subject=loan-1", "network");
  assert.deepEqual(activity.results.map((item: { operation: string }) => item.operation),
    ["/v1/borrow", "/v1/arrivals", "/v1/return", "/v1/convert-fee"]);
});

test("同一次到场只能减一次费，重复到场不叠加，仅查询站点不产生凭据", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/direction-suspensions", "network", suspend());
  await h.ok(`/v1/return-options?rentalId=loan-1&at=${START + 30 * MINUTE}`, "reader");
  await h.ok("/v1/arrivals", "hk-main", arrival());
  await h.ok("/v1/arrivals", "hk-main", arrival({ id: "arrive-2", arrivedAt: START + 40 * MINUTE, note: "再次到场" }));
  const returned = await h.ok("/v1/return", "mo-main", dock({
    id: "proof-mo", stationId: "mo-main", slot: 1, receivedAt: START + 70 * MINUTE,
  }));
  assert.equal(returned.invoice.waiver.arrivalReportId, "arrive-1");
  assert.equal(returned.invoice.waiver.arrivedAt, START + 30 * MINUTE);
  assert.equal(returned.invoice.originalCharge.fee, 900);
  assert.equal(returned.invoice.charge.fee, 300);
  const view = await h.ok("/v1/rental?rentalId=loan-1", "reader");
  assert.equal(view.arrivals.length, 2);
});

test("暂停窗口的登记、恢复与角色权限受到约束", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.reject("/v1/direction-suspensions", "alpha", suspend(), 403, "forbidden");
  await h.ok("/v1/direction-suspensions", "network", suspend());
  await h.reject("/v1/direction-suspensions", "network", suspend({ id: "sus-2", startsAt: START + 60 * MINUTE }),
    409, "suspension_overlap");
  await h.reject("/v1/resume-suspension", "network", resume({ resumeAt: START + 10 * MINUTE }),
    409, "suspension_window");
  await h.ok("/v1/resume-suspension", "network", resume());
  await h.reject("/v1/resume-suspension", "network", resume(), 409, "suspension_closed");

  await h.reject("/v1/arrivals", "mo-main", arrival(), 403, "forbidden");
  await h.reject("/v1/arrivals", "hk-main", arrival({ stationId: "mo-main" }), 403, "forbidden");
  await h.reject("/v1/arrivals", "hk-main", arrival({ arrivedAt: START }), 409, "not_suspended");
  await h.ok("/v1/arrivals", "hk-main", arrival({ arrivedAt: START + 30 * MINUTE }));

  const list = await h.ok(`/v1/suspensions?originId=alpha&at=${START + 210 * MINUTE}`, "alpha");
  assert.equal(list.results[0].id, "sus-1");
  assert.equal(list.results[0].resumeAt, START + 200 * MINUTE);
  await h.reject(`/v1/suspensions?originId=beta&at=${START}`, "alpha", undefined, 403, "forbidden");
});

test("没有有效到场凭据的归还不产生减费，归属方柜机不能登记跨区到场", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/direction-suspensions", "network", suspend());
  await h.reject("/v1/arrivals", "gd-spare", {
    ...arrival(), stationId: "gd-spare",
  }, 409, "arrival_home_station");
  await h.ok("/v1/resume-suspension", "network", resume());
  const returned = await h.ok("/v1/return", "hk-main", dock({ receivedAt: START + 205 * MINUTE }));
  assert.equal(returned.invoice.waiver, null);
  assert.equal(returned.invoice.charge.fee, returned.invoice.originalCharge.fee);
  assert.equal((await h.ok("/v1/audit", "network")).valid, true);
});

test("恢复时间早于已登记到场时拒绝补录，避免改写用户拒收事实", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h);
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/direction-suspensions", "network", suspend());
  await h.ok("/v1/arrivals", "hk-main", arrival());
  await h.reject("/v1/resume-suspension", "network",
    resume({ resumeAt: START + 25 * MINUTE }), 409, "resume_before_arrival");
  const current = await h.ok(`/v1/suspensions?originId=alpha&at=${START + 30 * MINUTE}`, "network");
  assert.equal(current.results[0].resumeAt, null);
});

test("暂停窗口终点不含，恢复后新借单重新继承该方向承诺", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h, { devices: 3 });
  await h.ok("/v1/agreements", "network", {
    id: "hk-renewed", origin: "alpha", host: "beta", hostRegion: "HK",
    effectiveAt: START + 50 * MINUTE, endsAt: START + 10 * DAY,
    honorUntil: START + 12 * DAY, hostFee: 151,
  });
  await h.ok("/v1/direction-suspensions", "network", suspend());
  await h.ok("/v1/resume-suspension", "network", resume());
  const issued = await h.ok("/v1/borrow", "gd-main", loan({
    id: "loan-after", customerId: "another", deviceId: "power-2", at: START + 200 * MINUTE,
  }));
  assert.ok(issued.promises.some((item: { id: string }) => item.id === "hk-renewed"));
  const options = await h.ok(`/v1/return-options?rentalId=loan-after&at=${START + 205 * MINUTE}`, "another");
  assert.ok(options.some((item: { stationId: string }) => item.stationId === "hk-main"));
  const returned = await h.ok("/v1/return", "hk-main", dock({
    id: "proof-after", rentalId: "loan-after", deviceId: "power-2", receivedAt: START + 210 * MINUTE,
  }));
  assert.equal(returned.invoice.waiver, null);
});
