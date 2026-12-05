import type { DatabaseSync } from "node:sqlite";
import type { FleetCatalog } from "../network/catalog.js";
import { clearingDay } from "../finance/clearing.js";
import { conflict } from "../shared/errors.js";
import { DAY, safeAdd } from "../shared/values.js";

interface ReturnLine {
  id: string;
  originId: string;
  stationId: string;
  hostId: string;
  time: number;
  damage: number;
  fee: number | null;
  statementId: string | null;
}

interface StationSummary {
  stationId: string;
  local: number;
  hosted: number;
  damaged: number;
}

interface CashTotals {
  count: number;
  amount: number;
}

function tally(rows: { amount: number }[]): CashTotals {
  return {
    count: rows.length,
    amount: rows.reduce((total, row) => safeAdd(total, row.amount), 0),
  };
}

export class OperationReports {
  constructor(private readonly db: DatabaseSync, private readonly fleet: FleetCatalog) {}

  private acceptedReturns(operatorId: string, start: number, end: number): ReturnLine[] {
    return this.db.prepare(`SELECT t.rental_id AS id,t.station_id AS stationId,t.host_id AS hostId,
        r.origin_id AS originId,t.received_at AS time,t.damage,a.fee,a.statement_id AS statementId
      FROM returns t JOIN rentals r ON r.id=t.rental_id LEFT JOIN accruals a ON a.rental_id=r.id
      WHERE t.received_at>=? AND t.received_at<? AND (r.origin_id=? OR t.host_id=?)
      ORDER BY t.received_at,t.rental_id`).all(start, end, operatorId, operatorId) as unknown as ReturnLine[];
  }

  private counterReceipts(operatorId: string, start: number, end: number) {
    const charges = this.db.prepare(`SELECT i.collected AS amount,i.rental_id AS rentalId,i.receipt,i.collected_at AS at
      FROM invoices i JOIN rentals r ON r.id=i.rental_id
      WHERE r.origin_id=? AND i.collected_at>=? AND i.collected_at<?
      ORDER BY i.collected_at,i.rental_id`).all(operatorId, start, end);
    const refunds = this.db.prepare(`SELECT f.amount,f.rental_id AS rentalId,f.complaint_id AS claimId,f.at
      FROM refunds f JOIN rentals r ON r.id=f.rental_id
      WHERE r.origin_id=? AND f.at>=? AND f.at<? ORDER BY f.at,f.complaint_id`)
      .all(operatorId, start, end);
    const collectedTotal = tally(charges.map(row => ({ amount: Number(row.amount) })));
    const refundTotal = tally(refunds.map(row => ({ amount: Number(row.amount) })));
    return { collectedTotal, refundTotal, net: collectedTotal.amount - refundTotal.amount, charges, refunds };
  }

  private stations(operatorId: string, returns: ReturnLine[]): StationSummary[] {
    const byStation = new Map<string, StationSummary>();
    for (const row of this.db.prepare("SELECT id FROM stations WHERE operator_id=? ORDER BY id").all(operatorId)) {
      const stationId = String(row.id);
      byStation.set(stationId, { stationId, local: 0, hosted: 0, damaged: 0 });
    }
    for (const entry of returns) {
      const stat = byStation.get(entry.stationId);
      if (!stat) {
        continue;
      }
      if (entry.originId === operatorId) {
        stat.local++;
      } else {
        stat.hosted++;
      }
      stat.damaged += entry.damage;
    }
    return [...byStation.values()];
  }

  private partnerDebits(operatorId: string, returns: ReturnLine[]) {
    const byHost = new Map<string, { hostId: string; open: number; sealed: number; missingRate: string[] }>();
    for (const entry of returns) {
      if (entry.originId !== operatorId || entry.hostId === operatorId) {
        continue;
      }
      let group = byHost.get(entry.hostId);
      if (!group) {
        group = { hostId: entry.hostId, open: 0, sealed: 0, missingRate: [] };
        byHost.set(entry.hostId, group);
      }
      if (entry.fee === null) {
        group.missingRate.push(entry.id);
      } else if (entry.statementId) {
        group.sealed = safeAdd(group.sealed, entry.fee);
      } else {
        group.open = safeAdd(group.open, entry.fee);
      }
    }
    return [...byHost.values()].sort((left, right) => left.hostId.localeCompare(right.hostId));
  }

  day(operatorId: string, start: number) {
    if (clearingDay(start) !== start) {
      conflict("invalid_day", "营运日报起点须是北京时间零时");
    }
    const operator = this.fleet.getOperator(operatorId);
    const end = start + DAY;
    const returns = this.acceptedReturns(operatorId, start, end);
    const transfer = this.db.prepare(`SELECT id,status,device_id AS deviceId,from_station AS source,
        destination,handed_at AS handedAt,received_at AS receivedAt
      FROM transfers WHERE owner_id=? AND
        ((handed_at>=? AND handed_at<?) OR (received_at>=? AND received_at<?))
      ORDER BY handed_at,id`).all(operator.id, start, end, start, end);
    return {
      operatorId,
      currency: operator.currency,
      periodStart: start,
      periodEnd: end,
      stations: this.stations(operator.id, returns),
      returns,
      debits: this.partnerDebits(operator.id, returns),
      counter: this.counterReceipts(operator.id, start, end),
      transfer,
    };
  }
}
