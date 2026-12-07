import type { DatabaseSync } from "node:sqlite";
import { conflict, invalid, missing } from "../shared/errors.js";
import { DAY, MINUTE, epoch, fields, id, integer } from "../shared/values.js";
import type { Currency } from "../shared/values.js";
import type { FleetCatalog } from "../network/catalog.js";

export interface Tariff {
  id: string;
  operatorId: string;
  currency: Currency;
  startsAt: number;
  endsAt: number;
  graceMinutes: number;
  stepMinutes: number;
  stepFee: number;
  dailyCap: number;
  totalCap: number;
}

export interface Charge {
  tariffId: string;
  currency: Currency;
  elapsedMs: number;
  freeMs: number;
  fee: number;
  slices: Array<{ day: number; steps: number; beforeCap: number; charged: number }>;
  longTail: null | {
    fullDays: number;
    fullDayBeforeCap: number;
    fullDayCharge: number;
    tailSteps: number;
    aggregateCharged: number;
  };
  ceilingApplied: boolean;
}

export interface WaiverSegment {
  start: number;
  end: number;
  durationMs: number;
}

export interface WaiverSnapshot {
  reason: string;
  arrivalReportId: string;
  suspensionId: string;
  rejectedStationId: string;
  arrivedAt: number;
  resumedAt: number | null;
  effectiveEnd: number;
  billedSegments: WaiverSegment[];
  waivedSegment: WaiverSegment;
  waivedMs: number;
  originalFee: number;
  waivedFee: number;
}

export interface InvoiceSnapshot {
  original: Charge;
  adjusted: Charge;
  waiver: WaiverSnapshot | null;
}

export interface Invoice {
  rentalId: string;
  charge: Charge;
  originalCharge: Charge;
  waiver: WaiverSnapshot | null;
  receipt: string | null;
  collected: number;
  collectedAt: number | null;
  refunded: number;
  lastChangeAt: number;
}

export function tariffInput(value: unknown): Omit<Tariff, "currency"> {
  const body = fields(value, [
    "id", "operatorId", "startsAt", "endsAt", "graceMinutes", "stepMinutes", "stepFee", "dailyCap", "totalCap",
  ]);
  const startsAt = epoch(body.startsAt, "计费开始");
  const endsAt = epoch(body.endsAt, "计费结束");
  if (startsAt >= endsAt) {
    invalid("计费版本时间窗口为空");
  }
  const stepFee = integer(body.stepFee, "计费单位金额", 1, 100_000);
  const dailyCap = integer(body.dailyCap, "单日封顶", stepFee, 1_000_000);
  return {
    id: id(body.id, "计费版本"),
    operatorId: id(body.operatorId, "运营方"),
    startsAt,
    endsAt,
    graceMinutes: integer(body.graceMinutes, "免费分钟数", 0, 180),
    stepMinutes: integer(body.stepMinutes, "计费单位分钟数", 1, 240),
    stepFee,
    dailyCap,
    totalCap: integer(body.totalCap, "订单封顶", dailyCap, 10_000_000),
  };
}

export function calculateCharge(tariff: Tariff, startedAt: number, endedAt: number): Charge {
  if (endedAt < startedAt) {
    conflict("return_before_borrow", "归还时间早于借出时间");
  }
  const elapsedMs = endedAt - startedAt;
  const freeMs = Math.min(elapsedMs, tariff.graceMinutes * MINUTE);
  const billedMs = elapsedMs - freeMs;
  const slices: Charge["slices"] = [];
  let rest = billedMs;
  let fee = 0;
  for (let day = 1; rest > 0 && day <= 366; day++) {
    const length = Math.min(rest, DAY);
    const steps = Math.ceil(length / (tariff.stepMinutes * MINUTE));
    const beforeCap = steps * tariff.stepFee;
    const charged = Math.min(beforeCap, tariff.dailyCap, tariff.totalCap - fee);
    slices.push({ day, steps, beforeCap, charged });
    fee += charged;
    rest -= length;
    if (fee === tariff.totalCap) {
      break;
    }
  }
  let longTail: Charge["longTail"] = null;
  if (rest > 0 && fee < tariff.totalCap) {
    const fullDays = Math.floor(rest / DAY);
    const fullDayBeforeCap = Math.ceil(DAY / (tariff.stepMinutes * MINUTE)) * tariff.stepFee;
    const fullDayCharge = Math.min(fullDayBeforeCap, tariff.dailyCap);
    const tailSteps = Math.ceil((rest % DAY) / (tariff.stepMinutes * MINUTE));
    const tailBeforeCap = tailSteps * tariff.stepFee;
    const tailCharge = Math.min(tailBeforeCap, tariff.dailyCap);
    const totalBeforeOrderCap = fullDays * fullDayCharge + tailCharge;
    const aggregateCharged = Math.min(tariff.totalCap - fee, totalBeforeOrderCap);
    longTail = {
      fullDays,
      fullDayBeforeCap,
      fullDayCharge,
      tailSteps,
      aggregateCharged,
    };
    fee += aggregateCharged;
  }
  const cappedTail = longTail !== null && (
    (longTail.fullDays > 0 && longTail.fullDayBeforeCap > longTail.fullDayCharge) ||
    longTail.tailSteps * tariff.stepFee > tariff.dailyCap
  );
  return {
    tariffId: tariff.id,
    currency: tariff.currency,
    elapsedMs,
    freeMs,
    fee,
    slices,
    longTail,
    ceilingApplied: fee === tariff.totalCap || cappedTail || slices.some(slice => slice.beforeCap > slice.charged),
  };
}

const TARIFF_FIELDS = `id,operator_id AS operatorId,currency,starts_at AS startsAt,ends_at AS endsAt,
grace_minutes AS graceMinutes,step_minutes AS stepMinutes,step_fee AS stepFee,daily_cap AS dailyCap,total_cap AS totalCap`;
const INVOICE_FIELDS = `rental_id AS rentalId,charge_json AS chargeJson,receipt,collected,collected_at AS collectedAt,refunded,
  changed_at AS lastChangeAt`;

export interface WaiverBasis {
  reason: string;
  arrivalReportId: string;
  suspensionId: string;
  rejectedStationId: string;
  arrivedAt: number;
  resumedAt: number | null;
}

function segment(start: number, end: number): WaiverSegment | null {
  if (end <= start) {
    return null;
  }
  return { start, end, durationMs: end - start };
}

export class Billing {
  constructor(private readonly db: DatabaseSync, private readonly fleet: FleetCatalog) {}

  addTariff(input: Omit<Tariff, "currency">): Tariff {
    const operator = this.fleet.getOperator(input.operatorId);
    const duplicate = this.db.prepare(`SELECT id FROM tariffs WHERE id=? OR
      (operator_id=? AND starts_at<? AND ends_at>?)`)
      .get(input.id, input.operatorId, input.endsAt, input.startsAt);
    if (duplicate) {
      conflict("tariff_overlap", "该运营方计费窗口重叠或版本号重复");
    }
    this.db.prepare("INSERT INTO tariffs VALUES(?,?,?,?,?,?,?,?,?,?)").run(
      input.id, input.operatorId, operator.currency, input.startsAt, input.endsAt, input.graceMinutes,
      input.stepMinutes, input.stepFee, input.dailyCap, input.totalCap,
    );
    return { ...input, currency: operator.currency };
  }

  tariffAt(operatorId: string, at: number): Tariff {
    const row = this.db.prepare(
      `SELECT ${TARIFF_FIELDS} FROM tariffs WHERE operator_id=? AND starts_at<=? AND ends_at>?`,
    ).get(operatorId, at, at);
    return row as unknown as Tariff ?? missing("可用计费版本");
  }

  createInvoice(
    rentalId: string,
    term: Tariff,
    startedAt: number,
    returnedAt: number,
    basis?: WaiverBasis,
  ): Invoice {
    const original = calculateCharge(term, startedAt, returnedAt);
    let adjusted = original;
    let waiver: WaiverSnapshot | null = null;
    if (basis) {
      const effectiveEnd = basis.resumedAt === null ? returnedAt : Math.min(basis.resumedAt, returnedAt);
      const waivedWindow = segment(basis.arrivedAt, effectiveEnd);
      const billedBefore = segment(startedAt, basis.arrivedAt);
      const billedAfter = segment(effectiveEnd, returnedAt);
      const billedSegments = [billedBefore, billedAfter].filter((item): item is WaiverSegment => item !== null);
      const billedMs = billedSegments.reduce((sum, item) => sum + item.durationMs, 0);
      adjusted = calculateCharge(term, startedAt, startedAt + billedMs);
      waiver = {
        reason: basis.reason,
        arrivalReportId: basis.arrivalReportId,
        suspensionId: basis.suspensionId,
        rejectedStationId: basis.rejectedStationId,
        arrivedAt: basis.arrivedAt,
        resumedAt: basis.resumedAt,
        effectiveEnd,
        billedSegments,
        waivedSegment: waivedWindow ?? { start: basis.arrivedAt, end: effectiveEnd, durationMs: 0 },
        waivedMs: waivedWindow?.durationMs ?? 0,
        originalFee: original.fee,
        waivedFee: original.fee - adjusted.fee,
      };
    }
    const snapshot: InvoiceSnapshot = { original, adjusted, waiver };
    this.db.prepare(`INSERT INTO invoices(rental_id,charge_json,collected,refunded,changed_at)
      VALUES(?,?,0,0,?)`).run(rentalId, JSON.stringify(snapshot), returnedAt);
    return this.getInvoice(rentalId);
  }

  getInvoice(rentalId: string): Invoice {
    const record = this.db.prepare(`SELECT ${INVOICE_FIELDS} FROM invoices WHERE rental_id=?`).get(rentalId);
    if (!record) {
      missing("归还账单");
    }
    const { chargeJson, ...row } = record as { chargeJson: string } & Record<string, unknown>;
    const parsed = JSON.parse(chargeJson) as InvoiceSnapshot | Charge;
    const snapshot = "original" in parsed && "adjusted" in parsed
      ? parsed
      : { original: parsed as Charge, adjusted: parsed as Charge, waiver: null };
    return {
      ...row,
      charge: snapshot.adjusted,
      originalCharge: snapshot.original,
      waiver: snapshot.waiver,
    } as unknown as Invoice;
  }

  collect(rentalId: string, receipt: string, amount: number, at: number): Invoice {
    const invoice = this.getInvoice(rentalId);
    if (invoice.receipt === receipt && invoice.collected === amount) {
      return invoice;
    }
    if (invoice.receipt) {
      conflict("invoice_already_paid", "账单已有收款凭据");
    }
    if (amount !== invoice.charge.fee) {
      conflict("collection_mismatch", "收款金额须等于订单原账单金额", { expected: invoice.charge.fee });
    }
    if (at < invoice.lastChangeAt) {
      conflict("collection_time", "收款时点早于账单生成时间");
    }
    const reused = this.db.prepare("SELECT rental_id FROM invoices WHERE receipt=?").get(receipt);
    if (reused) {
      conflict("receipt_reused", "收款凭据已用于另一笔订单");
    }
    this.db.prepare("UPDATE invoices SET receipt=?,collected=?,collected_at=?,changed_at=? WHERE rental_id=?")
      .run(receipt, amount, at, at, rentalId);
    return this.getInvoice(rentalId);
  }

  refund(rentalId: string, complaintId: string, amount: number, at: number): Invoice {
    const invoice = this.getInvoice(rentalId);
    if (!invoice.receipt || amount <= 0 || amount > invoice.collected - invoice.refunded) {
      conflict("refund_exceeds_balance", "可退金额不足或订单尚未收款");
    }
    if (at < invoice.lastChangeAt) {
      conflict("refund_time", "退款时点早于上一笔账单变更");
    }
    this.db.prepare("INSERT INTO refunds VALUES(?,?,?,?)").run(complaintId, rentalId, amount, at);
    this.db.prepare("UPDATE invoices SET refunded=refunded+?,changed_at=? WHERE rental_id=?")
      .run(amount, at, rentalId);
    return this.getInvoice(rentalId);
  }

  customerStatement(rentalId: string) {
    const invoice = this.getInvoice(rentalId);
    const refunds = this.db.prepare(
      "SELECT complaint_id AS complaintId,amount,at FROM refunds WHERE rental_id=? ORDER BY at,complaint_id",
    ).all(rentalId);
    return {
      ...invoice,
      outstanding: invoice.receipt ? 0 : invoice.charge.fee,
      netPaid: invoice.collected - invoice.refunded,
      refunds,
    };
  }
}
