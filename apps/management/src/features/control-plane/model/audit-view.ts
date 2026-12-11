import type { AuditEntry } from "./observability";

export interface AuditRow {
  entry: AuditEntry;
  repeats: AuditEntry[];
}

export interface AuditDay {
  key: string;
  label: string;
  rows: AuditRow[];
}

export function groupAuditEntries(entries: AuditEntry[], now = Date.now()): AuditDay[] {
  const days: AuditDay[] = [];
  for (const entry of entries) {
    const date = new Date(entry.occurredAt);
    const key = dayKey(date);
    let day = days[days.length - 1];
    if (!day || day.key !== key) {
      day = { key, label: dayLabel(date, now), rows: [] };
      days.push(day);
    }
    const last = day.rows[day.rows.length - 1];
    if (last && sameChange(last.entry, entry)) last.repeats.push(entry);
    else day.rows.push({ entry, repeats: [] });
  }
  return days;
}

function sameChange(left: AuditEntry, right: AuditEntry): boolean {
  return (
    left.action === right.action &&
    left.actor === right.actor &&
    left.projectId === right.projectId &&
    left.organizationId === right.organizationId &&
    left.environment === right.environment &&
    left.outcome === right.outcome &&
    left.resourceId === right.resourceId
  );
}

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function dayLabel(date: Date, now = Date.now()): string {
  const today = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(today.getDate() - 1);
  if (dayKey(date) === dayKey(today)) return "Today";
  if (dayKey(date) === dayKey(yesterday)) return "Yesterday";
  const parts = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? "";
  const label = `${part("weekday")} ${part("day")} ${part("month")}`;
  return date.getFullYear() === today.getFullYear() ? label : `${label} ${part("year")}`;
}

export interface AuditChange {
  label: string;
  before?: string;
  after: string;
}

const BEFORE_PREFIXES = ["previous", "old", "from"];

export function auditChanges(details: Record<string, unknown>): AuditChange[] {
  if (isRecord(details.before) && isRecord(details.after)) {
    const before = details.before;
    const after = details.after;
    const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return fields.flatMap((field) => {
      const next = display(after[field] ?? null);
      if (next === undefined) return [];
      const previous = display(before[field] ?? null);
      return [{ label: humanize(field), ...(previous !== undefined && previous !== next ? { before: previous } : {}), after: next }];
    });
  }
  const keys = Object.keys(details);
  const consumed = new Set<string>();
  const changes: AuditChange[] = [];
  for (const key of keys) {
    if (consumed.has(key)) continue;
    const beforeKey = keys.find((candidate) => BEFORE_PREFIXES.some((prefix) => candidate === `${prefix}${capitalize(key)}` || candidate === `${prefix}_${key}`));
    const after = display(details[key]);
    if (after === undefined) continue;
    if (beforeKey) {
      consumed.add(beforeKey);
      const before = display(details[beforeKey]);
      changes.push({ label: humanize(key), ...(before !== undefined ? { before } : {}), after });
    } else if (!BEFORE_PREFIXES.some((prefix) => key.startsWith(prefix) && keys.includes(uncapitalize(key.slice(prefix.length).replace(/^_/, ""))))) {
      changes.push({ label: humanize(key), after });
    }
  }
  return changes;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function display(value: unknown): string | undefined {
  if (value === null) return "none";
  if (typeof value === "string") return value === "[redacted]" ? undefined : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

export function humanize(key: string): string {
  const words = key
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .trim();
  return words ? words[0].toUpperCase() + words.slice(1) : key;
}

function capitalize(value: string): string {
  return value ? value[0].toUpperCase() + value.slice(1) : value;
}

function uncapitalize(value: string): string {
  return value ? value[0].toLowerCase() + value.slice(1) : value;
}
