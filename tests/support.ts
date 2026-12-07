import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { createService } from "../src/http/service.js";
import { DAY, MINUTE } from "../src/shared/values.js";

export const DAY_START = Date.UTC(2026, 10, 30, 16);
export const START = DAY_START + 8 * 60 * MINUTE;
export const END = START + 65 * MINUTE;

const ROLES = [
  ["network", "network"],
  ["finance", "finance"],
  ["origin", "alpha"],
  ["origin", "beta"],
  ["origin", "gamma"],
  ["station", "gd-main"],
  ["station", "gd-spare"],
  ["station", "hk-main"],
  ["station", "mo-main"],
  ["customer", "reader"],
  ["customer", "another"],
] as const;

export type Actor = typeof ROLES[number][1];

export async function harness() {
  const directory = await mkdtemp(join(tmpdir(), "bay-devices-"));
  const filename = join(directory, "shop.sqlite");
  const credentials = ROLES.map(([scope, id]) => ({
    scope, id, token: randomBytes(24).toString("hex"),
  }));
  let server: Server | undefined;
  let base = "";
  let serial = 0;

  async function start() {
    const next = createService({ database: filename, credentials });
    await new Promise<void>((resolve, reject) => {
      next.once("error", reject);
      next.listen(0, "127.0.0.1", () => resolve());
    });
    server = next;
    base = `http://127.0.0.1:${(next.address() as AddressInfo).port}`;
    return next;
  }

  async function shut() {
    const current = server;
    server = undefined;
    if (current) {
      await new Promise<void>((resolve, reject) => current.close(error => error ? reject(error) : resolve()));
    }
  }

  async function request(path: string, actor?: Actor, input?: unknown, key?: string) {
    const token = credentials.find(item => item.id === actor)?.token;
    const headers: Record<string, string> = token ? { authorization: "Bearer " + token } : {};
    if (input !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Idempotency-Key"] = key ?? "request-" + ++serial;
    }
    const result = await fetch(base + path, {
      headers,
      method: input === undefined ? "GET" : "POST",
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    return { status: result.status, body: await result.json() };
  }

  async function ok(path: string, actor?: Actor, input?: unknown, key?: string) {
    const result = await request(path, actor, input, key);
    assert.ok(result.status < 300, JSON.stringify(result));
    return result.body.data;
  }

  async function reject(path: string, actor: Actor, input: unknown, status: number, code: string, key?: string) {
    const result = await request(path, actor, input, key);
    assert.equal(result.status, status, JSON.stringify(result));
    assert.equal(result.body.code, code);
    return result.body;
  }

  try {
    await start();
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    filename,
    request, ok, reject,
    get base() { return base; },
    async restart() {
      await shut();
      await start();
    },
    async close() {
      await shut();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export type Harness = Awaited<ReturnType<typeof harness>>;

export async function register(h: Harness, options: { rate?: boolean; devices?: number; remoteSlots?: number } = {}) {
  await h.ok("/v1/operators", "network", { id: "alpha", name: "粤岸", region: "GD", currency: "CNY" });
  await h.ok("/v1/operators", "network", { id: "beta", name: "港岸", region: "HK", currency: "HKD" });
  await h.ok("/v1/operators", "network", { id: "gamma", name: "澳岸", region: "MO", currency: "MOP" });
  await h.ok("/v1/stations", "network", {
    id: "gd-main", name: "南站", region: "GD", operatorId: "alpha", mode: "online", slots: 4,
  });
  await h.ok("/v1/stations", "network", {
    id: "gd-spare", name: "西站", region: "GD", operatorId: "alpha", mode: "online", slots: 2,
  });
  await h.ok("/v1/stations", "network", {
    id: "hk-main", name: "海站", region: "HK", operatorId: "beta", mode: "online", slots: options.remoteSlots ?? 3,
  });
  await h.ok("/v1/stations", "network", {
    id: "mo-main", name: "湾站", region: "MO", operatorId: "gamma", mode: "online", slots: 2,
  });
  for (let slot = 1; slot <= (options.devices ?? 2); slot++) {
    await h.ok("/v1/devices", "alpha", { id: "power-" + slot, ownerId: "alpha", model: "湾岸 A", stationId: "gd-main", slot });
  }
  await h.ok("/v1/agreements", "network", {
    id: "hk-standard", origin: "alpha", host: "beta", hostRegion: "HK",
    effectiveAt: START - 2 * MINUTE, endsAt: START + 50 * MINUTE,
    honorUntil: START + 2 * DAY, hostFee: 151,
  });
  await h.ok("/v1/agreements", "network", {
    id: "mo-standard", origin: "alpha", host: "gamma", hostRegion: "MO",
    effectiveAt: START - 2 * MINUTE, endsAt: START + 50 * MINUTE,
    honorUntil: START + 2 * DAY, hostFee: 120,
  });
  await h.ok("/v1/tariffs", "alpha", {
    id: "initial-tariff", operatorId: "alpha", startsAt: DAY_START, endsAt: START + 2 * MINUTE,
    graceMinutes: 5, stepMinutes: 30, stepFee: 300, dailyCap: 1000, totalCap: 1800,
  });
  await h.ok("/v1/tariffs", "alpha", {
    id: "later-tariff", operatorId: "alpha", startsAt: START + 2 * MINUTE, endsAt: START + 100 * DAY,
    graceMinutes: 0, stepMinutes: 60, stepFee: 2000, dailyCap: 3000, totalCap: 7000,
  });
  if (options.rate) {
    await addRate(h);
  }
}

export async function addRate(h: Harness) {
  await h.ok("/v1/rates", "finance", {
    id: "rate-original", from: "HKD", to: "CNY", startsAt: START, endsAt: START + DAY,
    numerator: 9, denominator: 10,
  });
}

export function loan(overrides: Record<string, unknown> = {}) {
  return { id: "loan-1", customerId: "reader", stationId: "gd-main", deviceId: "power-1", at: START, ...overrides };
}

export function dock(overrides: Record<string, unknown> = {}) {
  return {
    id: "proof-1", rentalId: "loan-1", stationId: "hk-main", deviceId: "power-1",
    slot: 1, receivedAt: END, damageReported: false, ...overrides,
  };
}

export function closeDay(overrides: Record<string, unknown> = {}) {
  return { id: "clear-1", originId: "alpha", hostId: "beta", periodStart: DAY_START, at: START + DAY, ...overrides };
}

export function suspend(overrides: Record<string, unknown> = {}) {
  return {
    id: "sus-1", origin: "alpha", host: "beta", hostRegion: "HK",
    startsAt: START + 20 * MINUTE, note: "海站跨区归还暂停三小时", ...overrides,
  };
}

export function resume(overrides: Record<string, unknown> = {}) {
  return { id: "sus-1", resumeAt: START + 200 * MINUTE, note: "海站恢复接收", ...overrides };
}

export function arrival(overrides: Record<string, unknown> = {}) {
  return {
    id: "arrive-1", rentalId: "loan-1", stationId: "hk-main",
    arrivedAt: START + 30 * MINUTE, note: "到场被拒收，需要替代归还点", ...overrides,
  };
}
