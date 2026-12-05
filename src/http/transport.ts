import type { IncomingMessage, ServerResponse } from "node:http";
import { invalid, ServiceError } from "../shared/errors.js";
import { epoch, integer } from "../shared/values.js";

const MAX_REQUEST_BYTES = 24 * 1024;
const LIMITS = { min: 1, max: 100 };

export function send(res: ServerResponse, status: number, data: unknown): void {
  const payload = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": payload.length,
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

export function sendError(res: ServerResponse, error: unknown): void {
  if (error instanceof ServiceError) {
    send(res, error.status, { code: error.code, message: error.message, details: error.details });
    return;
  }
  if (error instanceof Error && /database is (?:locked|busy)/.test(error.message)) {
    res.setHeader("Retry-After", "1");
    send(res, 503, { code: "storage_busy", message: "暂时无法写入，请使用相同请求标记重试" });
    return;
  }
  console.error(error instanceof Error ? error.name + ": " + error.message : "未知服务错误");
  send(res, 500, { code: "internal_error", message: "服务未能完成请求" });
}

export async function jsonBody(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
    throw new ServiceError(415, "unsupported_media_type", "提交内容须使用 JSON");
  }
  const length = req.headers["content-length"];
  if (length && Number(length) > MAX_REQUEST_BYTES) {
    req.resume();
    throw new ServiceError(413, "body_too_large", "请求超过大小限制");
  }
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    const buffer = Buffer.from(part);
    size += buffer.length;
    if (size <= MAX_REQUEST_BYTES) {
      parts.push(buffer);
    }
  }
  if (size > MAX_REQUEST_BYTES) {
    throw new ServiceError(413, "body_too_large", "请求超过大小限制");
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
    return JSON.parse(text) as unknown;
  } catch {
    throw new ServiceError(400, "invalid_json", "请求包含无效的 UTF-8 或 JSON");
  }
}

export function queryInteger(query: URLSearchParams, key: string, min: number, max: number, defaultValue?: number): number {
  const raw = query.get(key);
  if (raw === null && defaultValue !== undefined) {
    return defaultValue;
  }
  if (raw === null || !/^\d+$/.test(raw)) {
    invalid(`缺少或无效的查询参数 ${key}`);
  }
  return integer(Number(raw), key, min, max);
}

export function queryTime(query: URLSearchParams, key = "at"): number {
  const raw = query.get(key);
  if (raw === null || !/^\d+$/.test(raw)) {
    invalid(`查询参数 ${key} 必须为毫秒时间戳`);
  }
  return epoch(Number(raw), key);
}

export function pageLimit(query: URLSearchParams): number {
  return queryInteger(query, "limit", LIMITS.min, LIMITS.max, 30);
}
