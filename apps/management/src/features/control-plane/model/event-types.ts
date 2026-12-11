import { z } from "zod";

export const eventTypeSchema = z.object({ type: z.string(), title: z.string(), description: z.string() });
export type EventTypeDefinition = z.infer<typeof eventTypeSchema>;

export const TEST_EVENT_TYPE = "webhook.test";

export type EventTypeSelection = { all: true } | { all: false; types: string[] };

export const ALL_EVENT_TYPES: EventTypeSelection = { all: true };

export function selectionFrom(eventTypes: readonly string[]): EventTypeSelection {
  return eventTypes.length === 0 ? ALL_EVENT_TYPES : { all: false, types: [...eventTypes] };
}

export function toggleEventType(selection: EventTypeSelection, type: string, catalogue: readonly EventTypeDefinition[]): EventTypeSelection {
  const current = new Set(selection.all ? [] : selection.types);
  if (current.has(type)) current.delete(type);
  else current.add(type);
  return { all: false, types: catalogue.map((entry) => entry.type).filter((entry) => current.has(entry)) };
}

export function eventTypesBody(selection: EventTypeSelection): { ok: true; eventTypes: string[] } | { ok: false; error: string } {
  if (selection.all) return { ok: true, eventTypes: [] };
  if (selection.types.length === 0) return { ok: false, error: "Choose at least one event type, or deliver all of them." };
  return { ok: true, eventTypes: selection.types };
}

export function eventTypesSummary(eventTypes: readonly string[], catalogue: readonly EventTypeDefinition[]): string {
  if (eventTypes.length === 0) return "All event types";
  if (eventTypes.length === 1) return catalogue.find((entry) => entry.type === eventTypes[0])?.title ?? eventTypes[0];
  return catalogue.length ? `${eventTypes.length} of ${catalogue.length} event types` : `${eventTypes.length} event types`;
}

export function selectionChanges(selection: EventTypeSelection, stored: readonly string[]): boolean {
  const body = eventTypesBody(selection);
  if (!body.ok) return true;
  return body.eventTypes.length !== stored.length || body.eventTypes.some((type, index) => type !== stored[index]);
}
