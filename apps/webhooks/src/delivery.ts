import { activeSecrets, DESTINATION_ID, type DestinationStore } from "./destination-store";
import { deliversEventType } from "./event-filter";
import type { Sender } from "./send";
import { signatureHeader } from "./signature";

export interface PushEnvelope {
  message?: { data?: string; attributes?: Record<string, string>; messageId?: string };
  deliveryAttempt?: number;
  subscription?: string;
}

export type DeliveryOutcome =
  | { ack: true; reason: "delivered" | "disabled" | "filtered"; eventId?: string; eventType?: string; status?: number }
  | {
      ack: false;
      reason: "unknown_destination" | "malformed_message" | "no_active_secret" | "rejected" | "unreachable";
      eventId?: string;
      eventType?: string;
      status?: number;
      error?: string;
    };

export async function deliver(
  destinationId: string,
  push: PushEnvelope,
  deps: { store: DestinationStore; send: Sender; now?: () => number },
): Promise<DeliveryOutcome> {
  if (!DESTINATION_ID.test(destinationId)) return { ack: false, reason: "unknown_destination" };
  const config = await deps.store.get(destinationId);
  if (!config) return { ack: false, reason: "unknown_destination" };

  const encoded = push.message?.data;
  const body = encoded ? Buffer.from(encoded, "base64").toString("utf8") : "";
  const { eventId, eventType } = parseEventHeader(body);
  if (typeof eventId !== "string" || !eventId) return { ack: false, reason: "malformed_message" };
  const event = { eventId, ...(eventType ? { eventType } : {}) };
  if (config.disabled) return { ack: true, reason: "disabled", ...event };

  const now = (deps.now ?? Date.now)();
  if (!deliversEventType(config, body)) return { ack: true, reason: "filtered", ...event };
  const secrets = activeSecrets(config, now);
  if (secrets.length === 0) return { ack: false, reason: "no_active_secret", ...event };
  const timestamp = Math.floor(now / 1000);
  const headers = {
    "content-type": "application/json",
    "user-agent": "APICenter-Webhooks/1.0",
    "webhook-id": eventId,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": signatureHeader(secrets, eventId, timestamp, body),
    "apicenter-delivery-attempt": String(push.deliveryAttempt ?? 1),
  };

  try {
    const { status } = await deps.send(config.url, headers, body);
    return status >= 200 && status < 300
      ? { ack: true, reason: "delivered", ...event, status }
      : { ack: false, reason: "rejected", ...event, status };
  } catch (error) {
    return { ack: false, reason: "unreachable", ...event, error: (error as Error).message.slice(0, 300) };
  }
}

function parseEventHeader(body: string): { eventId?: unknown; eventType?: string } {
  try {
    const parsed = JSON.parse(body) as { eventId?: unknown; eventType?: unknown };
    return { eventId: parsed.eventId, eventType: typeof parsed.eventType === "string" ? parsed.eventType : undefined };
  } catch {
    return {};
  }
}
