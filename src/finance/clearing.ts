import type { DatabaseSync } from "node:sqlite";
import { conflict, missing, ServiceError } from "../shared/errors.js";
import { DAY, divideRounded, epoch, fields, id, MINUTE, safeAdd } from "../shared/values.js";
import type { Currency } from "../shared/values.js";
import type { RoamingRules, Rate } from "../network/agreements.js";
import type { FleetCatalog } from "../network/catalog.js";
import type { Rental, ReturnReceipt } from "../rentals/lifecycle.js";

const UTC_PLUS_8 = 8 * 60 * MINUTE;

export interface Accrual {
  rentalId: string;
  returnId: string;
  originId: string;
  hostId: string;
  earnedAt: number;
  sourceFee: number;
  sourceCurrency: Currency;
  currency: Currency;
  fee: number | null;
  rate: Rate | null;
  statementId: string | null;
}

export interface Statement {
  id: string;
  originId: string;
  hostId: string;
  currency: Currency;
  periodStart: number;
  periodEnd: number;
  total: number;
  createdAt: number;
  acknowledgedAt: number | null;
}

export function clearingDay(at: number): number {
  return Math.floor((at + UTC_PLUS_8) / DAY) * DAY - UTC_PLUS_8;
}

export function closeInput(value: unknown) {
  const body = fields(value, ["id", "originId", "hostId", "periodStart", "at"]);
  return {
    id: id(body.id, "清算单"),
    originId: id(body.originId, "出借方"),
    hostId: id(body.hostId, "接收方"),
    periodStart: epoch(body.periodStart, "结算日开始"),
    at: epoch(body.at, "清单生成时间"),
  };
}

export function acknowledgeInput(value: unknown) {
  const body = fields(value, ["id", "at"]);
  return { id: id(body.id, "清算单"), at: epoch(body.at, "确认时间") };
}

const ACCRUAL_FIELDS = `rental_id AS rentalId,return_id AS returnId,origin_id AS originId,host_id AS hostId,
  earned_at AS earnedAt,source_fee AS sourceFee,source_currency AS sourceCurrency,currency,fee,
  rate_json AS rateJson,statement_id AS statementId`;
const STATEMENT_FIELDS = `id,origin_id AS originId,host_id AS hostId,currency,period_start AS periodStart,
  period_end AS periodEnd,total,created_at AS createdAt,ack_at AS acknowledgedAt`;

function decodeAccrual(row: Record<string, unknown>): Accrual {
  const { rateJson, ...record } = row;
  return { ...record, rate: rateJson == null ? null : JSON.parse(String(rateJson)) } as Accrual;
}

export class ClearingDesk {
  constructor(
    private readonly db: DatabaseSync,
    private readonly fleet: FleetCatalog,
    private readonly routes: RoamingRules,
  ) {}

  getAccrual(rentalId: string): Accrual | null {
    const row = this.db.prepare(`SELECT ${ACCRUAL_FIELDS} FROM accruals WHERE rental_id=?`).get(rentalId);
    return row ? decodeAccrual(row) : null;
  }

  private convert(amount: number, from: Currency, to: Currency, at: number) {
    if (!amount) {
      return { fee: 0, rate: null };
    }
    try {
      const rate = this.routes.rateAt(from, to, at);
      const fee = rate ? divideRounded(BigInt(amount) * BigInt(rate.numerator), BigInt(rate.denominator)) : amount;
      return { fee, rate };
    } catch (error) {
      if (error instanceof ServiceError && error.code === "not_found") {
        return { fee: null, rate: null };
      }
      throw error;
    }
  }

  postReturn(rental: Rental, receipt: ReturnReceipt) {
    if (!receipt.agreement) {
      return null;
    }
    const host = this.fleet.getOperator(receipt.hostId);
    const sourceFee = receipt.agreement.hostFee;
    const currency = rental.tariff.currency;
    const { rate, fee } = this.convert(sourceFee, host.currency, currency, receipt.receivedAt);
    this.db.prepare("INSERT INTO accruals VALUES(?,?,?,?,?,?,?,?,?,?,NULL)").run(
      rental.id, receipt.id, rental.originId, host.id, receipt.receivedAt, sourceFee, host.currency, currency,
      fee, rate === null ? null : JSON.stringify(rate),
    );
    return this.getAccrual(rental.id);
  }

  retryConversion(rentalId: string): Accrual {
    const receivable = this.getAccrual(rentalId) ?? missing("跨区应付");
    if (receivable.fee !== null) {
      return receivable;
    }
    const { fee, rate } = this.convert(receivable.sourceFee, receivable.sourceCurrency, receivable.currency, receivable.earnedAt);
    if (fee === null) {
      conflict("rate_pending", "原归还时点尚无可用汇率");
    }
    this.db.prepare("UPDATE accruals SET fee=?,rate_json=? WHERE rental_id=? AND fee IS NULL")
      .run(fee, JSON.stringify(rate), rentalId);
    return this.getAccrual(rentalId)!;
  }

  private bilateral(origin: string, host: string, periodStart: number, periodEnd: number): Accrual[] {
    return this.db.prepare(`SELECT ${ACCRUAL_FIELDS} FROM accruals
      WHERE origin_id=? AND host_id=? AND earned_at>=? AND earned_at<? ORDER BY earned_at,rental_id`)
      .all(origin, host, periodStart, periodEnd).map(decodeAccrual);
  }

  report(originId: string, hostId: string, periodStart: number) {
    if (clearingDay(periodStart) !== periodStart) {
      conflict("invalid_clearing_day", "清算日起点须是北京时间零时");
    }
    const operator = this.fleet.getOperator(originId);
    this.fleet.getOperator(hostId);
    const entries = this.bilateral(originId, hostId, periodStart, periodStart + DAY);
    const unsettled = entries.filter(entry => entry.statementId === null);
    return {
      originId,
      hostId,
      currency: operator.currency,
      periodStart,
      periodEnd: periodStart + DAY,
      pendingRates: unsettled.filter(entry => entry.fee === null).map(entry => entry.rentalId),
      statemented: entries.filter(entry => entry.statementId !== null).length,
      totalOpen: unsettled.reduce((sum, entry) => safeAdd(sum, entry.fee ?? 0), 0),
      entries,
    };
  }

  createStatement(input: ReturnType<typeof closeInput>) {
    const current = this.report(input.originId, input.hostId, input.periodStart);
    if (input.at < current.periodEnd) {
      conflict("clearing_period_open", "本结算日尚未结束");
    }
    if (this.db.prepare("SELECT id FROM statements WHERE id=?").get(input.id)) {
      conflict("statement_exists", "清算单编号已使用");
    }
    if (current.pendingRates.length) {
      conflict("pending_rates", "仍有无法折算的入柜费用", { rentals: current.pendingRates });
    }
    const entries = current.entries.filter(entry => entry.statementId === null);
    if (entries.length === 0) {
      conflict("nothing_to_clear", "这一结算日没有未出单接收费");
    }
    this.db.prepare("INSERT INTO statements VALUES(?,?,?,?,?,?,?,?,NULL)").run(
      input.id, input.originId, input.hostId, current.currency, current.periodStart,
      current.periodEnd, current.totalOpen, input.at,
    );
    const bind = this.db.prepare("UPDATE accruals SET statement_id=? WHERE rental_id=? AND statement_id IS NULL");
    for (const entry of entries) {
      bind.run(input.id, entry.rentalId);
    }
    return this.getStatement(input.id);
  }

  getStatement(key: string) {
    const record = this.db.prepare(`SELECT ${STATEMENT_FIELDS} FROM statements WHERE id=?`).get(key);
    const statement = record as unknown as Statement ?? missing("清算单");
    const entries = this.db.prepare(`SELECT ${ACCRUAL_FIELDS} FROM accruals
      WHERE statement_id=? ORDER BY earned_at,rental_id`).all(key).map(decodeAccrual);
    return { ...statement, entries };
  }

  acknowledge(key: string, at: number) {
    const statement = this.getStatement(key);
    if (at < statement.createdAt) {
      conflict("ack_before_statement", "确认时间早于清单生成");
    }
    if (statement.acknowledgedAt !== null) {
      return statement;
    }
    this.db.prepare("UPDATE statements SET ack_at=? WHERE id=?").run(at, key);
    return this.getStatement(key);
  }
}
