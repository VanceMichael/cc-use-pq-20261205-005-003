import type { DatabaseSync } from "node:sqlite";
import { conflict, missing } from "../shared/errors.js";
import { DAY, choice, epoch, fields, id, integer, text } from "../shared/values.js";
import type { RentalDesk } from "../rentals/lifecycle.js";
import type { Billing } from "../finance/charges.js";

const CATEGORIES = ["charge", "condition", "recognition"] as const;
const DECISIONS = ["declined", "refund"] as const;
type Category = typeof CATEGORIES[number];
type Decision = typeof DECISIONS[number];

export interface Claim {
  id: string;
  rentalId: string;
  customerId: string;
  category: Category;
  submittedAt: number;
  description: string;
  openedAgainstReturn: string;
  openedAgainstNet: number;
  decision: Decision | null;
  resolution: string | null;
  amount: number;
  resolvedAt: number | null;
}

export function openClaimInput(value: unknown) {
  const body = fields(value, ["id", "rentalId", "customerId", "category", "at", "description"]);
  return {
    id: id(body.id, "申诉"),
    rentalId: id(body.rentalId, "借单"),
    customerId: id(body.customerId, "用户"),
    category: choice(body.category, CATEGORIES, "申诉类型"),
    at: epoch(body.at, "申诉时间"),
    description: text(body.description, "申诉理由", 800),
  };
}

export function resolveClaimInput(value: unknown) {
  const body = fields(value, ["id", "decision", "amount", "at", "resolution"]);
  return {
    id: id(body.id, "申诉"),
    decision: choice(body.decision, DECISIONS, "结论"),
    amount: integer(body.amount, "退款金额", 0, 10_000_000),
    at: epoch(body.at, "处理时间"),
    resolution: text(body.resolution, "处理说明", 800),
  };
}

const CLAIM_FIELDS = `id,rental_id AS rentalId,customer_id AS customerId,category,submitted_at AS submittedAt,
  description,return_id AS openedAgainstReturn,net_at_open AS openedAgainstNet,decision,
  resolution,amount,resolved_at AS resolvedAt`;

export class ClaimsOffice {
  constructor(private readonly db: DatabaseSync, private readonly rentals: RentalDesk, private readonly billing: Billing) {}

  get(key: string): Claim {
    const row = this.db.prepare(`SELECT ${CLAIM_FIELDS} FROM claims WHERE id=?`).get(key);
    return row as unknown as Claim ?? missing("申诉");
  }

  open(input: ReturnType<typeof openClaimInput>): Claim {
    const rental = this.rentals.get(input.rentalId);
    if (rental.customerId !== input.customerId) {
      missing("借单");
    }
    const receipt = this.rentals.findReturn(rental.id) ?? missing("归还凭证");
    if (input.at < receipt.receivedAt || input.at >= receipt.receivedAt + 30 * DAY) {
      conflict("claim_window", "申诉须在正式归还后 30 天内进入处理");
    }
    const invoice = this.billing.getInvoice(rental.id);
    if (this.db.prepare("SELECT id FROM claims WHERE id=? OR (rental_id=? AND category=? AND decision IS NULL)")
      .get(input.id, input.rentalId, input.category)) {
      conflict("claim_already_open", "该类争议已有待办或申诉编号重复");
    }
    this.db.prepare(`INSERT INTO claims(id,rental_id,customer_id,category,submitted_at,description,return_id,net_at_open)
      VALUES(?,?,?,?,?,?,?,?)`).run(
      input.id, rental.id, rental.customerId, input.category, input.at, input.description,
      receipt.id, invoice.collected - invoice.refunded,
    );
    return this.get(input.id);
  }

  resolve(input: ReturnType<typeof resolveClaimInput>): Claim {
    const claim = this.get(input.id);
    if (claim.decision !== null) {
      conflict("claim_closed", "申诉已处理，原处理结果保留");
    }
    if (input.at < claim.submittedAt) {
      conflict("claim_time", "处理时间早于收到申诉");
    }
    if (input.decision === "refund") {
      this.billing.refund(claim.rentalId, claim.id, input.amount, input.at);
    } else if (input.amount !== 0) {
      conflict("decision_amount", "驳回决定的退款金额必须是零");
    }
    this.db.prepare("UPDATE claims SET decision=?,resolution=?,amount=?,resolved_at=? WHERE id=?").run(
      input.decision, input.resolution, input.amount, input.at, claim.id,
    );
    return this.get(input.id);
  }

  forRental(rentalId: string): Claim[] {
    return this.db.prepare(`SELECT ${CLAIM_FIELDS} FROM claims WHERE rental_id=? ORDER BY submitted_at,id`)
      .all(rentalId) as unknown as Claim[];
  }

  worklist(operatorId: string, after: string | undefined, limit: number) {
    const rows = this.db.prepare(`SELECT c.id,c.rental_id AS rentalId,c.category,c.submitted_at AS submittedAt
      FROM claims c JOIN rentals r ON r.id=c.rental_id
      WHERE r.origin_id=? AND c.decision IS NULL AND c.id>? ORDER BY c.id LIMIT ?`)
      .all(operatorId, after ?? "", limit + 1);
    const results = rows.slice(0, limit);
    return { results, next: rows.length > limit ? results.at(-1)?.id ?? null : null };
  }
}
