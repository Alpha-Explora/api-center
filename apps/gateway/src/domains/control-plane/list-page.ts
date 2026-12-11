import { Logger } from "@nestjs/common";
import { ValidationError } from "@shared/errors";

export const DEFAULT_PAGE_SIZE = 100;
export const UNPAGED_LIST_CAP = 500;
const cappedListLogger = new Logger("CappedList");

export function capList<T>(rows: T[], what: string): T[] {
  if (rows.length <= UNPAGED_LIST_CAP) return rows;
  cappedListLogger.warn(`${what} has more than ${UNPAGED_LIST_CAP} rows; listing the first ${UNPAGED_LIST_CAP}`);
  return rows.slice(0, UNPAGED_LIST_CAP);
}
export const MAX_PAGE_SIZE = 200;

export interface PageQuery {
  limit: number;
  after?: string[];
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export function parsePageQuery(query: unknown, arity: number): PageQuery {
  const fields = query && typeof query === "object" ? (query as Record<string, unknown>) : {};
  const rawLimit = fields.limit;
  let limit = DEFAULT_PAGE_SIZE;
  if (rawLimit !== undefined) {
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
      throw new ValidationError(`limit must be an integer from 1 to ${MAX_PAGE_SIZE}`);
    }
  }
  if (fields.cursor === undefined || fields.cursor === "") return { limit };
  return { limit, after: decodeKey(String(fields.cursor), arity) };
}

export function encodeKey(values: string[]): string {
  return Buffer.from(JSON.stringify(values), "utf8").toString("base64url");
}

function decodeKey(value: string, arity: number): string[] {
  const decoded = parseEncodedJson(value);
  if (Array.isArray(decoded) && decoded.length === arity && decoded.every((part) => typeof part === "string" && part.length <= 320)) {
    return decoded as string[];
  }
  throw new ValidationError("cursor is invalid; start again from the first page");
}

export function pageFrom<T>(rows: T[], limit: number, keyOf: (row: T) => string[]): Page<T> {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextCursor: rows.length > limit && last ? encodeKey(keyOf(last)) : null };
}

export function afterCreatedAt(after: string[] | undefined): Record<string, unknown> {
  if (!after) return {};
  const [at, id] = after;
  const createdAt = new Date(at);
  if (Number.isNaN(createdAt.getTime())) throw new ValidationError("cursor is invalid; start again from the first page");
  return { OR: [{ createdAt: { gt: createdAt } }, { createdAt, id: { gt: id } }] };
}

export function parseEncodedJson(value: string): unknown {
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}
