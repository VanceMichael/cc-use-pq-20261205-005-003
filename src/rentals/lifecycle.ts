import type { DatabaseSync } from "node:sqlite";
import { conflict, missing } from "../shared/errors.js";
import { DAY, epoch, fields, flag, id, integer, optionalId } from "../shared/values.js";
import type { Agreement, RoamingRules } from "../network/agreements.js";
import type { FleetCatalog, Slot, Station } from "../network/catalog.js";
import type { Billing, Tariff } from "../finance/charges.js";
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

const RENTAL_FIELDS = `id,customer_id AS customerId,device_id AS deviceId,origin_id AS originId,
 station_id AS originStation,started_at AS startedAt,tariff_json AS tariffJson,promises_json AS promisesJson`;
const RETURN_FIELDS = `id,rental_id AS rentalId,device_id AS deviceId,station_id AS stationId,
 host_id AS hostId,slot,received_at AS receivedAt,damage AS damageReported,agreement_json AS agreementJson`;

export class RentalDesk {
  constructor(
    private readonly db: DatabaseSync,
    private readonly fleet: FleetCatalog,
    private readonly routes: RoamingRules,
    private readonly billing: Billing,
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
    this.billing.createInvoice(rental.id, rental.tariff, rental.startedAt, input.receivedAt);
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
