import type { DatabaseSync } from "node:sqlite";
import { conflict, missing } from "../shared/errors.js";
import { choice, currency, fields, flag, id, integer, region, text } from "../shared/values.js";
import type { Currency, Region } from "../shared/values.js";

export type StationMode = "online" | "return_only" | "closed";
export type SlotState = "empty" | "ready" | "quarantine";

export interface Operator {
  id: string;
  name: string;
  region: Region;
  currency: Currency;
}

export interface Station {
  id: string;
  operatorId: string;
  region: Region;
  mode: StationMode;
  name: string;
  slots: number;
}

export interface Device {
  id: string;
  ownerId: string;
  model: string;
  condition: "good" | "damaged";
}

export interface Slot {
  stationId: string;
  number: number;
  state: SlotState;
  deviceId: string | null;
}

export interface OperatorInput extends Operator {}
export interface StationInput extends Station {}
export interface DeviceInput extends Omit<Device, "condition"> {
  stationId: string;
  slot: number;
}
export interface ModeInput {
  stationId: string;
  mode: StationMode;
}

export const STATION_MODES = ["online", "return_only", "closed"] as const;

export function operatorInput(value: unknown): OperatorInput {
  const body = fields(value, ["id", "name", "region", "currency"]);
  return {
    id: id(body.id, "运营方"),
    name: text(body.name, "名称"),
    region: region(body.region),
    currency: currency(body.currency),
  };
}

export function stationInput(value: unknown): StationInput {
  const body = fields(value, ["id", "name", "operatorId", "region", "mode", "slots"]);
  return {
    id: id(body.id, "柜机"),
    name: text(body.name, "名称"),
    operatorId: id(body.operatorId, "运营方"),
    region: region(body.region),
    mode: choice(body.mode, STATION_MODES, "柜机模式"),
    slots: integer(body.slots, "槽位数", 1, 64),
  };
}

export function deviceInput(value: unknown): DeviceInput {
  const body = fields(value, ["id", "ownerId", "model", "stationId", "slot"]);
  return {
    id: id(body.id, "设备"),
    ownerId: id(body.ownerId, "设备归属方"),
    model: text(body.model, "设备型号", 40),
    stationId: id(body.stationId, "柜机"),
    slot: integer(body.slot, "槽位", 1, 64),
  };
}

export function modeInput(value: unknown): ModeInput {
  const body = fields(value, ["stationId", "mode"]);
  return {
    stationId: id(body.stationId, "柜机"),
    mode: choice(body.mode, STATION_MODES, "柜机模式"),
  };
}

export function inspectionInput(value: unknown) {
  const body = fields(value, ["stationId", "slot", "passed", "note"]);
  return {
    stationId: id(body.stationId, "柜机"),
    slot: integer(body.slot, "槽位", 1, 64),
    passed: flag(body.passed, "检验结果"),
    note: text(body.note, "检验说明"),
  };
}

export class FleetCatalog {
  constructor(private readonly db: DatabaseSync) {}

  getOperator(key: string): Operator {
    const row = this.db.prepare("SELECT id,name,region,currency FROM operators WHERE id=?").get(key);
    return row as unknown as Operator ?? missing("运营方");
  }

  addOperator(input: OperatorInput): Operator {
    if (this.db.prepare("SELECT 1 FROM operators WHERE id=?").get(input.id)) {
      conflict("operator_exists", "运营方编号已登记");
    }
    this.db.prepare("INSERT INTO operators VALUES(?,?,?,?)").run(
      input.id, input.name, input.region, input.currency,
    );
    return this.getOperator(input.id);
  }

  getStation(key: string): Station {
    const row = this.db.prepare(
      "SELECT id,operator_id AS operatorId,region,mode,name,slots FROM stations WHERE id=?",
    ).get(key);
    return row as unknown as Station ?? missing("柜机");
  }

  addStation(input: StationInput): Station {
    const operator = this.getOperator(input.operatorId);
    if (operator.region !== input.region) {
      conflict("region_mismatch", "柜机与管理方的地区不一致");
    }
    if (this.db.prepare("SELECT 1 FROM stations WHERE id=?").get(input.id)) {
      conflict("station_exists", "柜机编号已登记");
    }
    this.db.prepare("INSERT INTO stations VALUES(?,?,?,?,?,?)").run(
      input.id, input.operatorId, input.region, input.mode, input.name, input.slots,
    );
    const insert = this.db.prepare("INSERT INTO slots(station_id,number,state) VALUES(?,?,'empty')");
    for (let number = 1; number <= input.slots; number++) {
      insert.run(input.id, number);
    }
    return this.getStation(input.id);
  }

  changeMode(input: ModeInput): Station {
    this.getStation(input.stationId);
    this.db.prepare("UPDATE stations SET mode=? WHERE id=?").run(input.mode, input.stationId);
    return this.getStation(input.stationId);
  }

  getDevice(deviceId: string): Device {
    const row = this.db.prepare("SELECT id,owner_id AS ownerId,model,condition FROM devices WHERE id=?").get(deviceId);
    return row as unknown as Device ?? missing("设备");
  }

  getSlot(stationId: string, number: number): Slot {
    const row = this.db.prepare(
      "SELECT station_id AS stationId,number,state,device_id AS deviceId FROM slots WHERE station_id=? AND number=?",
    ).get(stationId, number);
    return row as unknown as Slot ?? missing("槽位");
  }

  enroll(input: DeviceInput): Device {
    this.getOperator(input.ownerId);
    const station = this.getStation(input.stationId);
    if (station.operatorId !== input.ownerId) {
      conflict("initial_custody", "初次入网须由设备归属方的柜机接收");
    }
    this.requireEmptySlot(input.stationId, input.slot);
    if (this.db.prepare("SELECT 1 FROM devices WHERE id=?").get(input.id)) {
      conflict("device_exists", "设备已入网");
    }
    this.db.prepare("INSERT INTO devices VALUES(?,?,?,'good')").run(input.id, input.ownerId, input.model);
    this.putDevice(input.stationId, input.slot, input.id, "ready");
    return this.getDevice(input.id);
  }

  offerBorrow(stationId: string, deviceId?: string): { station: Station; slot: Slot; device: Device } {
    const station = this.getStation(stationId);
    if (station.mode !== "online") {
      conflict("borrow_unavailable", "该柜机当前不能借出");
    }
    const row = (deviceId
      ? this.db.prepare("SELECT number FROM slots WHERE station_id=? AND device_id=? AND state='ready'").get(stationId, deviceId)
      : this.db.prepare("SELECT number FROM slots WHERE station_id=? AND state='ready' ORDER BY number LIMIT 1").get(stationId));
    if (!row) {
      conflict("device_unavailable", "柜机没有符合条件的可借设备");
    }
    const slot = this.getSlot(stationId, Number(row.number));
    const device = this.getDevice(slot.deviceId!);
    if (device.condition !== "good" || device.ownerId !== station.operatorId) {
      conflict("custody_unreleased", "设备仍待归属方收回或完成检验");
    }
    return { station, slot, device };
  }

  dispense(slot: Slot): void {
    const result = this.db.prepare(
      "UPDATE slots SET device_id=NULL,state='empty' WHERE station_id=? AND number=? AND device_id=? AND state='ready'",
    ).run(slot.stationId, slot.number, slot.deviceId);
    if (result.changes !== 1) {
      conflict("custody_changed", "设备已从该槽位移走");
    }
  }

  requireEmptySlot(stationId: string, slot: number): void {
    const current = this.getSlot(stationId, slot);
    if (current.state !== "empty") {
      conflict("slot_occupied", "槽位已占用", { stationId, slot });
    }
  }

  putDevice(stationId: string, slot: number, deviceId: string, state: Exclude<SlotState, "empty">): void {
    const result = this.db.prepare(
      "UPDATE slots SET device_id=?,state=? WHERE station_id=? AND number=? AND state='empty'",
    ).run(deviceId, state, stationId, slot);
    if (result.changes !== 1) {
      conflict("slot_occupied", "槽位已占用", { stationId, slot });
    }
  }

  dock(station: Station, slot: number, device: Device, damaged: boolean): Slot {
    if (station.mode === "closed") {
      conflict("return_unavailable", "柜机停用，无法确认入柜");
    }
    this.requireEmptySlot(station.id, slot);
    const condition = damaged ? "damaged" : device.condition;
    const state = condition === "damaged" || station.operatorId !== device.ownerId ? "quarantine" : "ready";
    this.putDevice(station.id, slot, device.id, state);
    this.db.prepare("UPDATE devices SET condition=? WHERE id=?").run(condition, device.id);
    return this.getSlot(station.id, slot);
  }

  inspect(input: ReturnType<typeof inspectionInput>): Slot {
    const slot = this.getSlot(input.stationId, input.slot);
    if (!slot.deviceId || slot.state !== "quarantine") {
      conflict("inspection_not_needed", "只有隔离设备可办理检验");
    }
    const device = this.getDevice(slot.deviceId);
    const station = this.getStation(input.stationId);
    this.db.prepare("UPDATE devices SET condition=? WHERE id=?").run(input.passed ? "good" : "damaged", device.id);
    if (input.passed && device.ownerId === station.operatorId) {
      this.db.prepare("UPDATE slots SET state='ready' WHERE station_id=? AND number=?").run(station.id, slot.number);
    }
    return this.getSlot(station.id, slot.number);
  }

  releaseForTransfer(stationId: string, slotNumber: number, deviceId: string): void {
    const result = this.db.prepare(`UPDATE slots SET device_id=NULL,state='empty'
      WHERE station_id=? AND number=? AND device_id=? AND state='quarantine'`)
      .run(stationId, slotNumber, deviceId);
    if (result.changes !== 1) {
      conflict("transfer_custody_changed", "待交接设备不在登记的隔离槽位");
    }
  }

  receiveTransfer(stationId: string, slot: number, deviceId: string, conditionConfirmed: boolean): Slot {
    const station = this.getStation(stationId);
    const device = this.getDevice(deviceId);
    if (station.operatorId !== device.ownerId || station.mode === "closed") {
      conflict("owner_station_unavailable", "设备须由归属方的可用柜机接收");
    }
    const ready = conditionConfirmed && device.condition === "good";
    this.putDevice(stationId, slot, deviceId, ready ? "ready" : "quarantine");
    if (!conditionConfirmed) {
      this.db.prepare("UPDATE devices SET condition='damaged' WHERE id=?").run(deviceId);
    }
    return this.getSlot(stationId, slot);
  }

  inventory(stationId: string) {
    const station = this.getStation(stationId);
    const slots = this.db.prepare(
      "SELECT station_id AS stationId,number,state,device_id AS deviceId FROM slots WHERE station_id=? ORDER BY number",
    ).all(stationId) as unknown as Slot[];
    return {
      station,
      slots,
      available: station.mode === "online" ? slots.filter(slot => slot.state === "ready").length : 0,
      free: station.mode === "closed" ? 0 : slots.filter(slot => slot.state === "empty").length,
    };
  }
}
