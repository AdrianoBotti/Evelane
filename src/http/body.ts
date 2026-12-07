// Request bodies: one JSON object, each field checked by the route that reads
// it. The rule: a field left out keeps its default; a field that is sent but
// invalid is a 400 naming the field, and nothing changes.
import type { Context } from "hono";

// A body that fails validation. createApp's onError answers it with a 400
// and the message, so a route can throw it from anywhere before it writes.
export class BadRequest extends Error {}

export type Body = Record<string, unknown>;

// The JSON object a write sent; an empty body is {} (every field left out).
export async function jsonBody(c: Context): Promise<Body> {
  const text = await c.req.text();
  if (text.trim() === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new BadRequest("The body must be valid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new BadRequest("The body must be a JSON object");
  }
  return value as Body;
}

export function optString(body: Body, field: string): string | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new BadRequest(`${field} must be a string`);
  return v;
}

export function optInt(body: Body, field: string): number | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v)) throw new BadRequest(`${field} must be an integer`);
  return v;
}

export function optNumber(body: Body, field: string): number | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new BadRequest(`${field} must be a number`);
  return v;
}

export function optBool(body: Body, field: string): boolean | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new BadRequest(`${field} must be true or false`);
  return v;
}

// An array of ids (positive integers), duplicates dropped.
export function optIdList(body: Body, field: string): number[] | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((n) => typeof n === "number" && Number.isInteger(n) && n > 0)) {
    throw new BadRequest(`${field} must be an array of ids`);
  }
  return [...new Set(v as number[])];
}

export function optStringList(body: Body, field: string): string[] | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string")) {
    throw new BadRequest(`${field} must be an array of strings`);
  }
  return v as string[];
}

// An integer query parameter: `fallback` when left out, else an integer in
// [min, max], or a 400 naming the parameter.
export function queryInt(value: string | undefined, field: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  const n = /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new BadRequest(
      max === Number.MAX_SAFE_INTEGER ? `${field} must be an integer of at least ${min}` : `${field} must be an integer from ${min} to ${max}`,
    );
  }
  return n;
}
