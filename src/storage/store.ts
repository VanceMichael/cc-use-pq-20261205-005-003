import { DatabaseSync } from "node:sqlite";
import { conflict, invariant } from "../shared/errors.js";
import { fingerprint } from "../shared/values.js";
import { SCHEMA, VERSION } from "./schema.js";

export interface Action<T> {
  subject: string;
  response: T;
  facts: Record<string, unknown>;
}

export class Store {
  readonly db: DatabaseSync;
  private inTransaction = false;

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000");
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
      this.transaction(() => {
        const row = this.db.prepare("PRAGMA user_version").get();
        invariant(typeof row?.user_version === "number", "数据库版本不可读");
        if (row.user_version === 0) {
          this.db.exec(SCHEMA);
          this.db.exec(`PRAGMA user_version=${VERSION}`);
        } else if (row.user_version !== VERSION) {
          throw new Error(`数据库版本 ${row.user_version} 不兼容`);
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(callback: () => T, begin = "BEGIN IMMEDIATE"): T {
    invariant(!this.inTransaction, "不支持嵌套事务");
    this.db.exec(begin);
    this.inTransaction = true;
    try {
      const result = callback();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  read<T>(callback: () => T): T {
    return this.transaction(callback, "BEGIN");
  }

  write<T>(
    principal: string,
    operation: string,
    key: string,
    input: unknown,
    now: number,
    callback: () => Action<T>,
  ): { value: T; replayed: boolean } {
    const requestHash = fingerprint(input);
    return this.transaction(() => {
      const prior = this.db.prepare(`SELECT request_hash,response_json FROM request_results
        WHERE principal=? AND operation=? AND key=?`).get(principal, operation, key);
      if (prior) {
        if (prior.request_hash !== requestHash) {
          conflict("idempotency_conflict", "此请求标记已用于不同内容");
        }
        return { value: JSON.parse(String(prior.response_json)) as T, replayed: true };
      }
      const action = callback();
      this.db.prepare("INSERT INTO request_results VALUES(?,?,?,?,?)").run(
        principal, operation, key, requestHash, JSON.stringify(action.response),
      );
      this.db.prepare("INSERT INTO activity(principal,operation,subject,at,facts_json) VALUES(?,?,?,?,?)")
        .run(principal, operation, action.subject, now, JSON.stringify(action.facts));
      return { value: action.response, replayed: false };
    });
  }

  trace(subject: string, after: number, limit: number) {
    const rows = this.db.prepare(`SELECT sequence,principal,operation,subject,at,facts_json AS factsJson FROM activity
      WHERE subject=? AND sequence>? ORDER BY sequence LIMIT ?`).all(subject, after, limit + 1);
    const results = rows.slice(0, limit).map(({ factsJson, ...entry }) => ({
      ...entry,
      sequence: Number(entry.sequence),
      facts: JSON.parse(String(factsJson)) as Record<string, unknown>,
    }));
    return {
      results,
      next: rows.length > limit ? results.at(-1)?.sequence ?? null : null,
    };
  }

  close() {
    this.db.close();
  }
}
