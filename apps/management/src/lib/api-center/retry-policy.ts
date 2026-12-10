import { ApiError } from "./client-core";

export const MAX_RETRIES = 3;
const MAX_DELAY_MS = 8_000;

export function isTransientError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500;
}

export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  return failureCount < MAX_RETRIES && isTransientError(error);
}

export function retryDelay(attempt: number, error: unknown, random: () => number = Math.random): number {
  if (error instanceof ApiError && error.retryAfterSeconds !== undefined) {
    return Math.min(error.retryAfterSeconds * 1000, MAX_DELAY_MS);
  }
  const base = Math.min(1000 * 2 ** attempt, MAX_DELAY_MS);
  return Math.round(base / 2 + random() * (base / 2));
}
