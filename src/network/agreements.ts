import type { DatabaseSync } from "node:sqlite";
import { conflict, invalid, missing } from "../shared/errors.js";
import { currency, DAY, epoch, fields, id, integer, region } from "../shared/values.js";
import type { Currency, Region } from "../shared/values.js";
import type { FleetCatalog, Station } from "./catalog.js";
import type { SuspensionOffice } from "./suspensions.js";

export interface Agreement {
  id: string;
  origin: string;
  host: string;
  hostRegion: Region;
  effectiveAt: number;
  endsAt: number;
  hostFee: number;
  honorUntil: number;
}

export interface Rate {
  id: string;
  from: Currency;
  to: Currency;
  startsAt: number;
  endsAt: number;
  numerator: number;
  denominator: number;
}

export function agreementInput(value: unknown): Agreement {
  const body = fields(value, ["id", "origin", "host", "hostRegion", "effectiveAt", "endsAt", "hostFee", "honorUntil"]);
  const effectiveAt = epoch(body.effectiveAt, "协议开始");
  const endsAt = epoch(body.endsAt, "协议结束");
  const honorUntil = epoch(body.honorUntil, "存量订单接收截止");
  if (effectiveAt >= endsAt || endsAt > honorUntil || honorUntil - endsAt > DAY * 30) {
    invalid("协议有效期与存量接收窗口无效");
  }
  const origin = id(body.origin, "出借方");
  const host = id(body.host, "接收方");
  if (origin === host) {
    invalid("自营归还无需互认协议");
  }
  return {
    id: id(body.id, "协议"),
    origin,
    host,
    hostRegion: region(body.hostRegion),
    effectiveAt,
    endsAt,
    hostFee: integer(body.hostFee, "接收服务费", 0, 50_000),
    honorUntil,
  };
}

export function rateInput(value: unknown): Rate {
  const body = fields(value, ["id", "from", "to", "startsAt", "endsAt", "numerator", "denominator"]);
  const from = currency(body.from);
  const to = currency(body.to);
  const startsAt = epoch(body.startsAt, "汇率开始");
  const endsAt = epoch(body.endsAt, "汇率结束");
  if (from === to || startsAt >= endsAt) {
    invalid("汇率方向或窗口无效");
  }
  return {
    id: id(body.id, "汇率"),
    from,
    to,
    startsAt,
    endsAt,
    numerator: integer(body.numerator, "汇率分子", 1, 1_000_000),
    denominator: integer(body.denominator, "汇率分母", 1, 1_000_000),
  };
}

const AGREEMENT_FIELDS = `id,origin,host,host_region AS hostRegion,effective_at AS effectiveAt,
  ends_at AS endsAt,host_fee AS hostFee,honor_until AS honorUntil`;
const RATE_FIELDS = `id,source AS "from",target AS "to",starts_at AS startsAt,ends_at AS endsAt,numerator,denominator`;

export class RoamingRules {
  constructor(
    private readonly db: DatabaseSync,
    private readonly fleet: FleetCatalog,
    private readonly suspensions: SuspensionOffice,
  ) {}

  addAgreement(input: Agreement): Agreement {
    this.fleet.getOperator(input.origin);
    const host = this.fleet.getOperator(input.host);
    if (host.region !== input.hostRegion) {
      conflict("host_region_mismatch", "协议的接收地区与接收方不一致");
    }
    const collision = this.db.prepare(`SELECT id FROM agreements WHERE id=? OR
      (origin=? AND host=? AND host_region=? AND effective_at<? AND ends_at>?)`)
      .get(input.id, input.origin, input.host, input.hostRegion, input.endsAt, input.effectiveAt);
    if (collision) {
      conflict("agreement_overlap", "同一方向的借用窗口重叠或协议编号重复");
    }
    this.db.prepare("INSERT INTO agreements VALUES(?,?,?,?,?,?,?,?)").run(
      input.id, input.origin, input.host, input.hostRegion, input.effectiveAt,
      input.endsAt, input.hostFee, input.honorUntil,
    );
    return input;
  }

  promisesAtBorrow(origin: string, at: number): Agreement[] {
    const rows = this.db.prepare(`SELECT ${AGREEMENT_FIELDS} FROM agreements
      WHERE origin=? AND effective_at<=? AND ends_at>? ORDER BY host,host_region,id`)
      .all(origin, at, at) as unknown as Agreement[];
    const suspended = this.suspensions.suspendedDirectionsAt(origin, at);
    return rows.filter(row => !suspended.has(`${row.host}\u0000${row.hostRegion}`));
  }

  canReturn(promises: Agreement[], origin: string, station: Station, at: number): Agreement | null {
    if (station.mode === "closed") {
      conflict("return_unavailable", "柜机暂停接收");
    }
    if (origin === station.operatorId) {
      return null;
    }
    const promised = promises.find(row => row.host === station.operatorId && row.hostRegion === station.region);
    if (!promised) {
      conflict("route_not_promised", "出借时没有生效的该方向互认协议");
    }
    if (at >= promised.honorUntil) {
      conflict("route_honor_ended", "借用凭证的跨区接收窗口已结束");
    }
    const suspension = this.suspensions.covering(origin, station.operatorId, station.region, at);
    if (suspension) {
      conflict("direction_suspended", "该接收方向处于暂停窗口，请登记到场并选择替代接收点", {
        suspensionId: suspension.id, startsAt: suspension.startsAt, resumeAt: suspension.resumeAt,
      });
    }
    return promised;
  }

  returnOptions(promises: Agreement[], origin: string, at: number) {
    const results = [];
    for (const row of this.db.prepare("SELECT id FROM stations ORDER BY id").all()) {
      const station = this.fleet.getStation(String(row.id));
      if (station.mode === "closed") {
        continue;
      }
      const agreement = promises.find(item => item.host === station.operatorId &&
        item.hostRegion === station.region && at < item.honorUntil);
      if (station.operatorId !== origin && !agreement) {
        continue;
      }
      if (station.operatorId !== origin &&
        this.suspensions.covering(origin, station.operatorId, station.region, at)) {
        continue;
      }
      const free = this.fleet.inventory(station.id).free;
      if (!free) {
        continue;
      }
      results.push({
        stationId: station.id,
        region: station.region,
        free,
        agreementId: station.operatorId === origin ? null : agreement?.id ?? null,
      });
    }
    return results;
  }

  addRate(input: Rate): Rate {
    const duplicate = this.db.prepare(`SELECT id FROM rates WHERE id=? OR
      (source=? AND target=? AND starts_at<? AND ends_at>?)`)
      .get(input.id, input.from, input.to, input.endsAt, input.startsAt);
    if (duplicate) {
      conflict("rate_overlap", "同一币种方向汇率重叠或编号重复");
    }
    this.db.prepare("INSERT INTO rates VALUES(?,?,?,?,?,?,?)").run(
      input.id, input.from, input.to, input.startsAt, input.endsAt, input.numerator, input.denominator,
    );
    return input;
  }

  rateAt(from: Currency, to: Currency, at: number): Rate | null {
    if (from === to) {
      return null;
    }
    const row = this.db.prepare(`SELECT ${RATE_FIELDS} FROM rates
      WHERE source=? AND target=? AND starts_at<=? AND ends_at>?`).get(from, to, at, at);
    return row as unknown as Rate ?? missing("入账时点的换算汇率");
  }
}
