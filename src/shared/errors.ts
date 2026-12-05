export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

export function invalid(message: string): never {
  throw new ServiceError(422, "invalid_input", message);
}

export function missing(resource: string): never {
  throw new ServiceError(404, "not_found", `${resource}不存在`);
}

export function conflict(code: string, message: string, details?: Record<string, unknown>): never {
  throw new ServiceError(409, code, message, details);
}

export function forbidden(message: string): never {
  throw new ServiceError(403, "forbidden", message);
}

export function invariant(ok: unknown, message: string): asserts ok {
  if (!ok) {
    throw new Error(message);
  }
}
