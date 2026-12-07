import type { DatabaseSync } from "node:sqlite";
import { conflict, missing } from "../shared/errors.js";
import { DAY, epoch, fields, id, region, text } from "../shared/values.js";
import type { Region } from "../shared/values.js";
import type { FleetCatalog } from "./catalog.js";

export interface DirectionSuspension {
  id: string;
  origin: string;
  host: string;
  hostRegion: Region;
  startsAt: number;
  resumeAt: number | null;
  note: string;
  createdAt: number;
}

export function suspensionInput(value: unknown): Omit<DirectionSuspension, "resumeAt" | "createdAt"> {
  const body = fields(value, ["id", "origin", "host", "hostRegion", "startsAt", "note"]);
  const startsAt = epoch(body.startsAt, "暂停开始");
  const origin = id(body.origin, "出借方");
  const host = id(body.host, "暂停接收方");
  if (origin === host) {
    conflict("suspension_direction", "自营方向不能登记跨区暂停");
  }
  return {
    id: id(body.id, "暂停记录"),
    origin,
    host,
    hostRegion: region(body.hostRegion),
    startsAt,
    note: text(body.note, "暂停说明", 400),
  };
}

export function suspensionResumeInput(value: unknown) {
  const body = fields(value, ["id", "resumeAt", "note"]);
  return {
    id: id(body.id, "暂停记录"),
    resumeAt: epoch(body.resumeAt, "恢复接收时间"),
    note: text(body.note, "恢复说明", 400),
  };
}

const SUSPENSION_FIELDS = `id,origin,host,host_region AS hostRegion,starts_at AS startsAt,
  resume_at AS resumeAt,note,created_at AS createdAt`;

export class SuspensionOffice {
  constructor(private readonly db: DatabaseSync, private readonly fleet: FleetCatalog) {}

  get(key: string): DirectionSuspension {
    const row = this.db.prepare(`SELECT ${SUSPENSION_FIELDS} FROM direction_suspensions WHERE id=?`).get(key);
    return row as unknown as DirectionSuspension ?? missing("方向暂停记录");
  }

  private overlap(origin: string, host: string, hostRegion: Region, startsAt: number, excludeId?: string) {
    const rows = this.db.prepare(`SELECT id FROM direction_suspensions
      WHERE origin=? AND host=? AND host_region=?
        AND (resume_at IS NULL OR resume_at>?)
        AND (? IS NULL OR id<>?)`)
      .all(origin, host, hostRegion, startsAt, excludeId ?? null, excludeId ?? null);
    return rows;
  }

  open(input: ReturnType<typeof suspensionInput>, at: number): DirectionSuspension {
    this.fleet.getOperator(input.origin);
    const host = this.fleet.getOperator(input.host);
    if (host.region !== input.hostRegion) {
      conflict("host_region_mismatch", "暂停方向的接收地区与接收方不一致");
    }
    if (this.db.prepare("SELECT 1 FROM direction_suspensions WHERE id=?").get(input.id)) {
      conflict("suspension_exists", "暂停记录编号已使用");
    }
    if (this.overlap(input.origin, input.host, input.hostRegion, input.startsAt).length) {
      conflict("suspension_overlap", "该方向已有覆盖此时点的暂停窗口");
    }
    this.db.prepare(`INSERT INTO direction_suspensions(id,origin,host,host_region,starts_at,resume_at,note,created_at)
      VALUES(?,?,?,?,?,NULL,?,?)`).run(
      input.id, input.origin, input.host, input.hostRegion, input.startsAt, input.note, at,
    );
    return this.get(input.id);
  }

  resume(input: ReturnType<typeof suspensionResumeInput>): DirectionSuspension {
    const current = this.get(input.id);
    if (current.resumeAt !== null) {
      conflict("suspension_closed", "暂停解除记录已登记，原恢复时间保留");
    }
    if (input.resumeAt <= current.startsAt) {
      conflict("suspension_window", "恢复接收时间须晚于暂停开始时间");
    }
    if (input.resumeAt - current.startsAt > 30 * DAY) {
      conflict("suspension_window", "单次暂停窗口不得超过 30 天");
    }
    const arrival = this.db.prepare(`SELECT a.arrived_at AS arrivedAt FROM arrival_reports a
      JOIN stations c ON c.id=a.station_id
      JOIN rentals r ON r.id=a.rental_id
      WHERE r.origin_id=? AND c.operator_id=? AND c.region=? AND a.arrived_at>=?
      ORDER BY a.arrived_at LIMIT 1`)
      .get(current.origin, current.host, current.hostRegion, current.startsAt);
    if (arrival && Number((arrival as { arrivedAt: number }).arrivedAt) >= input.resumeAt) {
      conflict("resume_before_arrival", "恢复时间不得早于该方向已登记的用户到场时间");
    }
    this.db.prepare("UPDATE direction_suspensions SET resume_at=?,note=? WHERE id=? AND resume_at IS NULL")
      .run(input.resumeAt, `${current.note}｜${input.note}`, input.id);
    return this.get(input.id);
  }

  /** 返回覆盖 at 时点、且接收柜机与暂停方向匹配的暂停记录。 */
  covering(origin: string, host: string, hostRegion: Region, at: number): DirectionSuspension | null {
    const row = this.db.prepare(`SELECT ${SUSPENSION_FIELDS} FROM direction_suspensions
      WHERE origin=? AND host=? AND host_region=? AND starts_at<=? AND (resume_at IS NULL OR resume_at>?)
      ORDER BY starts_at DESC,id LIMIT 1`).get(origin, host, hostRegion, at, at);
    return row as unknown as DirectionSuspension | null;
  }

  /** 新借单签发时点处于暂停中的方向（origin, host, hostRegion）集合。 */
  suspendedDirectionsAt(origin: string, at: number): Set<string> {
    const rows = this.db.prepare(`SELECT host,host_region AS hostRegion FROM direction_suspensions
      WHERE origin=? AND starts_at<=? AND (resume_at IS NULL OR resume_at>?)`).all(origin, at, at) as
      unknown as Array<{ host: string; hostRegion: Region }>;
    return new Set(rows.map(row => `${row.host}\u0000${row.hostRegion}`));
  }

  list(origin: string | null, at: number) {
    const rows = origin
      ? this.db.prepare(`SELECT ${SUSPENSION_FIELDS} FROM direction_suspensions WHERE origin=?
          AND starts_at<=? ORDER BY starts_at DESC,id`).all(origin, at)
      : this.db.prepare(`SELECT ${SUSPENSION_FIELDS} FROM direction_suspensions
          WHERE starts_at<=? ORDER BY starts_at DESC,id`).all(at);
    return rows as unknown as DirectionSuspension[];
  }
}
