import type { DatabaseSync } from "node:sqlite";
import { conflict, missing } from "../shared/errors.js";
import { epoch, fields, flag, id, integer, text } from "../shared/values.js";
import type { FleetCatalog } from "../network/catalog.js";

const TRANSFER_FIELDS = `id,device_id AS deviceId,from_station AS fromStation,from_slot AS fromSlot,
  destination,owner_id AS ownerId,status,requested_at AS requestedAt,handed_at AS handedAt,
  received_at AS receivedAt,received_slot AS receivedSlot,note`;

export type TransferStatus = "requested" | "transit" | "received" | "cancelled";

export interface Transfer {
  id: string;
  deviceId: string;
  fromStation: string;
  fromSlot: number;
  destination: string;
  ownerId: string;
  status: TransferStatus;
  requestedAt: number;
  handedAt: number | null;
  receivedAt: number | null;
  receivedSlot: number | null;
  note: string | null;
}

export function requestTransferInput(value: unknown) {
  const body = fields(value, ["id", "deviceId", "fromStation", "fromSlot", "destination", "at"]);
  return {
    id: id(body.id, "调回单"),
    deviceId: id(body.deviceId, "设备"),
    fromStation: id(body.fromStation, "交出柜机"),
    fromSlot: integer(body.fromSlot, "交出槽位", 1, 64),
    destination: id(body.destination, "接收柜机"),
    at: epoch(body.at, "发起时间"),
  };
}

export function handoverInput(value: unknown) {
  const body = fields(value, ["id", "deviceId", "at"]);
  return { id: id(body.id, "调回单"), deviceId: id(body.deviceId, "现场设备"), at: epoch(body.at, "交接时间") };
}

export function receiveTransferInput(value: unknown) {
  const body = fields(value, ["id", "deviceId", "at", "slot", "conditionConfirmed"]);
  return {
    id: id(body.id, "调回单"),
    deviceId: id(body.deviceId, "现场设备"),
    at: epoch(body.at, "接回时间"),
    slot: integer(body.slot, "接收槽位", 1, 64),
    conditionConfirmed: flag(body.conditionConfirmed, "设备外观完好"),
  };
}

export function cancelTransferInput(value: unknown) {
  const body = fields(value, ["id", "note"]);
  return { id: id(body.id, "调回单"), note: text(body.note, "撤回原因", 400) };
}

export class TransferOffice {
  constructor(private readonly db: DatabaseSync, private readonly fleet: FleetCatalog) {}

  get(key: string): Transfer {
    const row = this.db.prepare(`SELECT ${TRANSFER_FIELDS} FROM transfers WHERE id=?`).get(key);
    return row as unknown as Transfer ?? missing("设备调回单");
  }

  open(input: ReturnType<typeof requestTransferInput>): Transfer {
    const device = this.fleet.getDevice(input.deviceId);
    const source = this.fleet.getStation(input.fromStation);
    const slot = this.fleet.getSlot(source.id, input.fromSlot);
    const target = this.fleet.getStation(input.destination);
    if (source.operatorId === device.ownerId || slot.deviceId !== device.id || slot.state !== "quarantine") {
      conflict("transfer_not_held", "设备必须仍在异地接收方的隔离槽位");
    }
    if (target.operatorId !== device.ownerId || target.mode === "closed") {
      conflict("transfer_bad_destination", "接回地点须为设备归属方的可用柜机");
    }
    if (this.db.prepare("SELECT id FROM transfers WHERE id=? OR (device_id=? AND status IN ('requested','transit'))")
      .get(input.id, device.id)) {
      conflict("transfer_exists", "设备已有待办调回单或调回单编号重复");
    }
    this.db.prepare(`INSERT INTO transfers(id,device_id,from_station,from_slot,destination,owner_id,status,requested_at)
      VALUES(?,?,?,?,?,?,'requested',?)`).run(
      input.id, device.id, source.id, slot.number, target.id, device.ownerId, input.at,
    );
    return this.get(input.id);
  }

  handover(input: ReturnType<typeof handoverInput>) {
    const transfer = this.get(input.id);
    if (transfer.status !== "requested" || input.at < transfer.requestedAt) {
      conflict("handover_state", "仅已申请且未交出设备可办理交接");
    }
    if (transfer.deviceId !== input.deviceId) {
      conflict("handover_wrong_device", "现场设备与调回单不同");
    }
    this.fleet.releaseForTransfer(transfer.fromStation, transfer.fromSlot, transfer.deviceId);
    this.db.prepare("UPDATE transfers SET status='transit',handed_at=? WHERE id=?").run(input.at, transfer.id);
    return this.get(transfer.id);
  }

  receive(input: ReturnType<typeof receiveTransferInput>) {
    const transfer = this.get(input.id);
    if (transfer.status !== "transit" || transfer.handedAt === null || input.at < transfer.handedAt) {
      conflict("transfer_not_in_transit", "设备没有可接回的交接记录");
    }
    if (transfer.deviceId !== input.deviceId) {
      conflict("transfer_wrong_device", "到场设备与交接记录不同");
    }
    const slot = this.fleet.receiveTransfer(transfer.destination, input.slot, transfer.deviceId, input.conditionConfirmed);
    this.db.prepare("UPDATE transfers SET status='received',received_at=?,received_slot=? WHERE id=?")
      .run(input.at, slot.number, transfer.id);
    return { transfer: this.get(transfer.id), slot };
  }

  cancel(input: ReturnType<typeof cancelTransferInput>) {
    const transfer = this.get(input.id);
    if (transfer.status !== "requested") {
      conflict("transfer_in_progress", "设备交出以后不能直接撤回调回单");
    }
    this.db.prepare("UPDATE transfers SET status='cancelled',note=? WHERE id=?").run(input.note, transfer.id);
    return this.get(transfer.id);
  }

  stationInbox(stationId: string, after: string | undefined, limit: number) {
    this.fleet.getStation(stationId);
    const rows = this.db.prepare(`SELECT ${TRANSFER_FIELDS} FROM transfers WHERE id>?
      AND ((from_station=? AND status='requested') OR (destination=? AND status='transit'))
      ORDER BY id LIMIT ?`).all(after ?? "", stationId, stationId, limit + 1) as unknown as Transfer[];
    const results = rows.slice(0, limit);
    return { results, next: rows.length > limit ? results.at(-1)?.id ?? null : null };
  }
}
