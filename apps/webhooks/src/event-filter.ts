import type { DestinationConfig } from "./destination-store";

export const ALWAYS_DELIVERED_EVENT_TYPES: ReadonlySet<string> = new Set(["webhook.test"]);

export function deliversEventType(config: Pick<DestinationConfig, "eventTypes">, body: string): boolean {
  if (!config.eventTypes?.length) return true;
  let eventType: unknown;
  try {
    eventType = (JSON.parse(body) as { eventType?: unknown }).eventType;
  } catch {
    return true;
  }
  if (typeof eventType !== "string") return true;
  return ALWAYS_DELIVERED_EVENT_TYPES.has(eventType) || config.eventTypes.includes(eventType);
}
