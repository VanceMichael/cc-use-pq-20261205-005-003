import { createHash, timingSafeEqual } from "node:crypto";
import { forbidden, invalid, ServiceError } from "../shared/errors.js";
import { choice, fields, id } from "../shared/values.js";

export const SCOPES = ["network", "origin", "station", "customer", "finance"] as const;
export type Scope = typeof SCOPES[number];
export interface Principal {
  scope: Scope;
  id: string;
}
interface Credential extends Principal {
  token: string;
}

function hash(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function configPrincipals(value: unknown): Credential[] {
  if (!Array.isArray(value) || !value.length || value.length > 1000) {
    invalid("访问配置需要 1 至 1000 个凭据");
  }
  const entries = value.map(raw => {
    const body = fields(raw, ["scope", "id", "token"]);
    if (typeof body.token !== "string" || !/^[A-Za-z0-9_.~-]{24,256}$/.test(body.token)) {
      invalid("访问凭据必须为 24 至 256 个允许的字符");
    }
    return { scope: choice(body.scope, SCOPES, "角色"), id: id(body.id, "账号编号"), token: body.token };
  });
  if (new Set(entries.map(entry => entry.token)).size !== entries.length) {
    invalid("访问凭据不能重复");
  }
  return entries;
}

export function authenticateWith(credentials: Credential[]) {
  const entries = credentials.map(({ token, ...principal }) => ({ digest: hash(token), principal }));
  return (authorization: string | undefined): Principal => {
    const match = /^Bearer ([A-Za-z0-9_.~-]{24,256})$/.exec(authorization ?? "");
    if (!match) {
      throw new ServiceError(401, "unauthenticated", "缺少有效访问凭据");
    }
    const candidate = hash(match[1]);
    const record = entries.find(entry => timingSafeEqual(entry.digest, candidate));
    if (!record) {
      throw new ServiceError(401, "unauthenticated", "访问凭据无效");
    }
    return record.principal;
  };
}

export function requireScope(actor: Principal, ...scopes: Scope[]): void {
  if (!scopes.includes(actor.scope)) {
    forbidden("该角色没有此操作权限");
  }
}

export function requireStation(actor: Principal, stationId: string): void {
  requireScope(actor, "station");
  if (actor.id !== stationId) {
    forbidden("柜机凭据与办理位置不一致");
  }
}

export function requireOrigin(actor: Principal, operatorId: string): void {
  requireScope(actor, "origin");
  if (actor.id !== operatorId) {
    forbidden("借单由另一运营方办理");
  }
}

export function requireCustomer(actor: Principal, customerId: string): void {
  requireScope(actor, "customer");
  if (actor.id !== customerId) {
    forbidden("此请求不属于当前用户");
  }
}

export function principalKey(actor: Principal): string {
  return `${actor.scope}:${actor.id}`;
}
