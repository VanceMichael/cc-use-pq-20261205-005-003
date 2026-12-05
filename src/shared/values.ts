import { createHash } from "node:crypto";
import { invalid } from "./errors.js";

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
export const MAX_EPOCH = Date.UTC(2100, 0, 1);
export type Currency = "CNY" | "HKD" | "MOP";
export type Region = "GD" | "HK" | "MO";
export type Json = null | string | number | boolean | Json[] | { [key: string]: Json };
export type Fields = Record<string, unknown>;

export function object(input: unknown, label: string): Fields {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    invalid(`${label}必须是对象`);
  }
  return input as Fields;
}

export function fields(input: unknown, allowed: readonly string[]): Fields {
  const value = object(input, "请求");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`不识别的字段 ${key}`);
    }
  }
  return value;
}

export function id(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value)) {
    invalid(`${label}无效`);
  }
  return value;
}

export function text(value: unknown, label: string, max = 160): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    invalid(`${label}应为 1 至 ${max} 个字符`);
  }
  return value.trim();
}

export function integer(value: unknown, label: string, low: number, high: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < low || value > high) {
    invalid(`${label}应为 ${low} 至 ${high} 的整数`);
  }
  return value;
}

export function epoch(value: unknown, label: string): number {
  return integer(value, label, 0, MAX_EPOCH);
}

export function flag(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    invalid(`${label}必须为布尔值`);
  }
  return value;
}

export function choice<T extends string>(value: unknown, options: readonly T[], label: string): T {
  if (typeof value !== "string" || !options.includes(value as T)) {
    invalid(`${label}必须为 ${options.join("、")} 之一`);
  }
  return value as T;
}

export function region(value: unknown): Region {
  return choice(value, ["GD", "HK", "MO"], "地区");
}

export function currency(value: unknown): Currency {
  return choice(value, ["CNY", "HKD", "MOP"], "币种");
}

export function optionalId(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : id(value, label);
}

export function safeAdd(left: number, right: number): number {
  const result = left + right;
  if (!Number.isSafeInteger(result)) {
    invalid("金额累计超出安全范围");
  }
  return result;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().filter(key => (value as Fields)[key] !== undefined)
        .map(key => [key, canonical((value as Fields)[key])]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value));
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function divideRounded(numerator: bigint, denominator: bigint): number {
  const result = (numerator * 2n + denominator) / (denominator * 2n);
  const number = Number(result);
  if (!Number.isSafeInteger(number)) {
    invalid("换算后金额超出安全范围");
  }
  return number;
}
