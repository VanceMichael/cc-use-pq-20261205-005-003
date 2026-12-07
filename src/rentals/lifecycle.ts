import type { DatabaseSync } from "node:sqlite";
import { conflict, missing } from "../shared/errors.js";
import { DAY, epoch, fields, flag, id, integer, optionalId, text } from "../shared/values.js";
import type { Agreement, RoamingRules } from "../network/agreements.js";
import type { FleetCatalog, Slot, Station } from "../network/catalog.js";
import type { SuspensionOffice, DirectionSuspension } from "../network/suspensions.js";
import type { Billing, Tariff, WaiverBasis } from "../finance/charges.js";
import { calculateCharge } from "../finance/charges.js";

export interface Rental {
  id: string;
  customerId: string;
  deviceId: string;
  originId: string;
  originStation: string;
  startedAt: number;
  tariff: Tariff;
  promises: Agreement[];
}

export interface ReturnReceipt {
  id: string;
  rentalId: string;
  deviceId: string;
  stationId: string;
  hostId: string;
  slot: number;
  receivedAt: number;
  damageReported: boolean;
  agreement: Agreement | null;
}

export interface ArrivalReport {
  id: string;
  rentalId: string;
  stationId: string;
  arrivedAt: number;
  note: string;
  createdAt: number;
  suspensionId: string | null;
}

export function borrowInput(value: unknown) {
  const body = fields(value, ["id", "customerId", "stationId", "deviceId", "at"]);
  return {
    id: id(body.id, "借单"),
    customerId: id(body.customerId, "用户"),
    stationId: id(body.stationId, "出借柜机"),
    deviceId: optionalId(body.deviceId, "设备"),
    at: epoch(body.at, "借出时间"),
  };
}

export function returnInput(value: unknown) {
  const body = fields(value, ["id", "rentalId", "deviceId", "stationId", "slot", "receivedAt", "damageReported"]);
  return {
    id: id(body.id, "入柜凭证"),
    rentalId: id(body.rentalId, "借单"),
    deviceId: id(body.deviceId, "设备"),
    stationId: id(body.stationId, "接收柜机"),
    slot: integer(body.slot, "槽位", 1, 64),
    receivedAt: epoch(body.receivedAt, "入柜时间"),
    damageReported: flag(body.damageReported, "外观损坏"),
  };
}

export function paymentInput(value: unknown) {
  const body = fields(value, ["rentalId", "receipt", "amount", "at"]);
  return {
    rentalId: id(body.rentalId, "借单"),
    receipt: id(body.receipt, "收款凭据"),
    amount: integer(body.amount, "金额", 0, 10_000_000),
    at: epoch(body.at, "收款时间"),
  };
}

export function arrivalInput(value: unknown) {
  const body = fields(value, ["id", "rentalId", "stationId", "arrivedAt", "note"]);
  return {
    id: id(body.id, "到场凭据"),
    rentalId: id(body.rentalId, "借单"),
    stationId: id(body.stationId, "拒收柜机"),
    arrivedAt: epoch(body.arrivedAt, "到场时间"),
    note: text(body.note, "现场情况", 400),
  };
}

const RENTAL_FIELDS = `id,customer_id AS customerId,device_id AS deviceId,origin_id AS originId,
 station_id AS originStation,started_at AS startedAt,tariff_json AS tariffJson,promises_json AS promisesJson`;
const RETURN_FIELDS = `id,rental_id AS rentalId,device_id AS deviceId,station_id AS stationId,
 host_id AS hostId,slot,received_at AS receivedAt,damage AS damageReported,agreement_json AS agreementJson`;
const ARRIVAL_FIELDS = `id,rental_id AS rentalId,station_id AS stationId,arrived_at AS arrivedAt,note,created_at AS createdAt`;

export class RentalDesk {
  constructor(
    private readonly db: DatabaseSync,
    private readonly fleet: FleetCatalog,
    private readonly routes: RoamingRules,
    private readonly billing: Billing,
    private readonly suspensions: SuspensionOffice,
  ) {}

  get(rentalId: string): Rental {
    const record = this.db.prepare(`SELECT ${RENTAL_FIELDS} FROM rentals WHERE id=?`).get(rentalId);
    if (!record) {
      missing("借单");
    }
    const { tariffJson, promisesJson, ...row } = record;
    return {
      ...row,
      tariff: JSON.parse(String(tariffJson)),
      promises: JSON.parse(String(promisesJson)),
    } as Rental;
  }

  findReturn(rentalId: string): ReturnReceipt | null {
    const record = this.db.prepare(`SELECT ${RETURN_FIELDS} FROM returns WHERE rental_id=?`).get(rentalId);
    if (!record) {
      return null;
    }
    const { agreementJson, damageReported, ...row } = record;
    return {
      ...row,
      damageReported: damageReported === 1,
      agreement: agreementJson === null ? null : JSON.parse(String(agreementJson)),
    } as ReturnReceipt;
  }

  listArrivals(rentalId: string): ArrivalReport[] {
    const rental = this.get(rentalId);
    const rows = this.db.prepare(`SELECT ${ARRIVAL_FIELDS} FROM arrival_reports
      WHERE rental_id=? ORDER BY arrived_at,id`).all(rentalId) as
      unknown as Array<Omit<ArrivalReport, "suspensionId">>;
    return rows.map(row => {
      const station = this.fleet.getStation(row.stationId);
      const suspension = this.suspensions.covering(
        rental.originId, station.operatorId, station.region, row.arrivedAt);
      return { ...row, suspensionId: suspension?.id ?? null };
    }) as ArrivalReport[];
  }

  recordArrival(input: ReturnType<typeof arrivalInput>, now: number): ArrivalReport {
    const rental = this.get(input.rentalId);
    if (this.findReturn(rental.id)) {
      conflict("already_returned", "借单已正式入柜，不能再登记现场到场");
    }
    if (input.arrivedAt < rental.startedAt) {
      conflict("arrival_before_borrow", "到场时间早于借出时间");
    }
    const station = this.fleet.getStation(input.stationId);
    if (station.operatorId === rental.originId) {
      conflict("arrival_home_station", "归属方柜机不适用跨区暂停到场凭据");
    }
    const promised = rental.promises.find(item =>
      item.host === station.operatorId && item.hostRegion === station.region);
    if (!promised || input.arrivedAt >= promised.honorUntil) {
      conflict("route_not_promised", "该柜机不在借单签发时承诺的跨区接收窗口内");
    }
    const covering = this.suspensions.covering(rental.originId, station.operatorId, station.region, input.arrivedAt);
    if (!covering) {
      conflict("not_suspended", "该到场时点方向没有生效的暂停记录");
    }
    const duplicate = this.db.prepare(
      "SELECT id FROM arrival_reports WHERE rental_id=? AND station_id=? AND arrived_at=?",
    ).get(rental.id, station.id, input.arrivedAt);
    if (duplicate) {
      conflict("arrival_duplicate", "同一次到场已经登记，不能重复计算减费", {
        arrivalReportId: String((duplicate as { id: string }).id),
      });
    }
    if (this.db.prepare("SELECT 1 FROM arrival_reports WHERE id=?").get(input.id)) {
      conflict("arrival_evidence_reused", "到场凭据编号已经使用");
    }
    this.db.prepare("INSERT INTO arrival_reports(id,rental_id,station_id,arrived_at,note,created_at) VALUES(?,?,?,?,?,?)")
      .run(input.id, rental.id, station.id, input.arrivedAt, input.note, now);
    return {
      id: input.id, rentalId: rental.id, stationId: station.id, arrivedAt: input.arrivedAt,
      note: input.note, createdAt: now, suspensionId: covering.id,
    };
  }

  /** 以最早一次有效到场作为唯一减费依据；多次到场或重复登记不叠加减费。 */
  private waiverBasis(rental: Rental, receipt: ReturnReceipt): WaiverBasis | null {
    const arrivals = this.db.prepare(`SELECT a.id AS id,a.station_id AS stationId,a.arrived_at AS arrivedAt
      FROM arrival_reports a WHERE a.rental_id=? ORDER BY a.arrived_at,a.id`).all(rental.id) as
      unknown as Array<{ id: string; stationId: string; arrivedAt: number }>;
    for (const arrival of arrivals) {
      if (arrival.arrivedAt >= receipt.receivedAt) {
        continue;
      }
      const station = this.fleet.getStation(arrival.stationId);
      const suspension: DirectionSuspension | null =
        this.suspensions.covering(rental.originId, station.operatorId, station.region, arrival.arrivedAt);
      if (!suspension) {
        continue;
      }
      return {
        reason: `暂停期间在${station.id}被拒收，凭到场${arrival.id}核减等待时间`,
        arrivalReportId: arrival.id,
        suspensionId: suspension.id,
        rejectedStationId: arrival.stationId,
        arrivedAt: arrival.arrivedAt,
        resumedAt: suspension.resumeAt,
      };
    }
    return null;
  }

  estimate(stationId: string, at: number, durationMinutes: number) {
    const { station, device } = this.fleet.offerBorrow(stationId);
    const tariff = this.billing.tariffAt(station.operatorId, at);
    const promises = this.routes.promisesAtBorrow(station.operatorId, at);
    return {
      tariff,
      deviceModel: device.model,
      estimate: calculateCharge(tariff, at, at + durationMinutes * 60_000),
      possibleReturnStations: this.routes.returnOptions(promises, station.operatorId, at),
      validThrough: tariff.endsAt,
    };
  }

  private requireAvailableCustomer(customerId: string): void {
    const row = this.db.prepare(`SELECT r.id FROM rentals r LEFT JOIN returns e ON e.rental_id=r.id
      WHERE r.customer_id=? AND e.rental_id IS NULL`).get(customerId);
    if (row) {
      conflict("customer_has_open_rental", "该用户已有尚未归还的设备", { rentalId: row.id });
    }
  }

  borrow(input: ReturnType<typeof borrowInput>): Rental {
    this.requireAvailableCustomer(input.customerId);
    if (this.db.prepare("SELECT 1 FROM rentals WHERE id=?").get(input.id)) {
      conflict("rental_exists", "借单编号已使用");
    }
    const { station, slot, device } = this.fleet.offerBorrow(input.stationId, input.deviceId);
    const tariff = this.billing.tariffAt(station.operatorId, input.at);
    const promises = this.routes.promisesAtBorrow(station.operatorId, input.at);
    this.fleet.dispense(slot);
    this.db.prepare("INSERT INTO rentals VALUES(?,?,?,?,?,?,?,?)").run(
      input.id, input.customerId, device.id, station.operatorId, station.id, input.at,
      JSON.stringify(tariff), JSON.stringify(promises),
    );
    return this.get(input.id);
  }

  private returnStation(rental: Rental, stationId: string, time: number): { station: Station; agreement: Agreement | null } {
    if (time < rental.startedAt) {
      conflict("return_before_borrow", "入柜时间早于借出");
    }
    const station = this.fleet.getStation(stationId);
    const agreement = this.routes.canReturn(rental.promises, rental.originId, station, time);
    return { station, agreement };
  }

  acceptReturn(input: ReturnType<typeof returnInput>): { rental: Rental; receipt: ReturnReceipt; slot: Slot } {
    const rental = this.get(input.rentalId);
    if (this.findReturn(rental.id)) {
      conflict("already_returned", "借单已有正式入柜记录");
    }
    if (this.db.prepare("SELECT 1 FROM returns WHERE id=?").get(input.id)) {
      conflict("return_evidence_reused", "入柜凭证已经用于归还");
    }
    if (input.deviceId !== rental.deviceId) {
      conflict("wrong_device", "入柜设备与借单登记设备不一致");
    }
    const { station, agreement } = this.returnStation(rental, input.stationId, input.receivedAt);
    const slot = this.fleet.dock(station, input.slot, this.fleet.getDevice(rental.deviceId), input.damageReported);
    this.db.prepare("INSERT INTO returns VALUES(?,?,?,?,?,?,?,?,?)").run(
      input.id, rental.id, rental.deviceId, station.id, station.operatorId, input.slot,
      input.receivedAt, Number(input.damageReported), agreement === null ? null : JSON.stringify(agreement),
    );
    const basis = this.waiverBasis(rental, {
      id: input.id, rentalId: rental.id, deviceId: rental.deviceId, stationId: station.id,
      hostId: station.operatorId, slot: input.slot, receivedAt: input.receivedAt,
      damageReported: input.damageReported, agreement,
    });
    this.billing.createInvoice(rental.id, rental.tariff, rental.startedAt, input.receivedAt, basis ?? undefined);
    const receipt = this.findReturn(rental.id)!;
    return { rental, receipt, slot };
  }

  returnOptions(rentalId: string, at: number) {
    const rental = this.get(rentalId);
    if (at < rental.startedAt || this.findReturn(rentalId)) {
      return [];
    }
    return this.routes.returnOptions(rental.promises, rental.originId, at);
  }

  listOpen(operatorId: string, at: number, overdueDays: number) {
    this.fleet.getOperator(operatorId);
    const cutoff = at - overdueDays * DAY;
    const rows = this.db.prepare(`SELECT r.id,r.device_id AS deviceId,r.customer_id AS customerId,r.started_at AS startedAt
      FROM rentals r LEFT JOIN returns p ON p.rental_id=r.id
      WHERE r.origin_id=? AND p.rental_id IS NULL AND r.started_at<=? ORDER BY r.started_at,r.id LIMIT 250`)
      .all(operatorId, cutoff);
    return { operatorId, asOf: at, overdueDays, rentals: rows };
  }
}
