import { z as zod, type z } from "zod";
import { request } from "@/lib/api-center/client-core";
import type { EnvironmentKind } from "../model/control-plane";

const BASE = "/api/local/control-plane";

export async function call<T>(schema: z.ZodType<T>, path: string, init?: RequestInit): Promise<T> {
  const response = await request<{ data: unknown }>(`${BASE}/${path}`, init);
  return schema.parse(response.data);
}

export async function callPage<T>(item: z.ZodType<T>, path: string, cursor?: string): Promise<{ items: T[]; nextCursor: string | null }> {
  const separator = path.includes("?") ? "&" : "?";
  const response = await request<{ data: unknown; meta?: { nextCursor?: string | null } }>(
    `${BASE}/${path}${cursor ? `${separator}cursor=${encodeURIComponent(cursor)}` : ""}`,
  );
  return { items: zod.array(item).parse(response.data), nextCursor: response.meta?.nextCursor ?? null };
}

export const MAX_LIST_PAGES = 50;

export async function callAll<T>(item: z.ZodType<T>, path: string, maxPages = MAX_LIST_PAGES): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await callPage(item, path, cursor);
    items.push(...result.items);
    if (!result.nextCursor) return items;
    cursor = result.nextCursor;
  }
  throw new Error(`This list has more than ${items.length} entries, too many to show here.`);
}

export function send(method: "POST" | "PUT" | "DELETE", body?: unknown): RequestInit {
  return { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
}

export const org = (organizationId: string) => `organizations/${encodeURIComponent(organizationId)}`;
export const project = (organizationId: string, projectId: string) =>
  `${org(organizationId)}/projects/${encodeURIComponent(projectId)}`;
export const env = (organizationId: string, projectId: string, kind: EnvironmentKind) =>
  `${project(organizationId, projectId)}/environments/${kind}`;
export const app = (organizationId: string, projectId: string, kind: EnvironmentKind, applicationId: string) =>
  `${env(organizationId, projectId, kind)}/applications/${encodeURIComponent(applicationId)}`;
