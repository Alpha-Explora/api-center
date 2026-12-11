import { z } from "zod";
import { request } from "@/lib/api-center/client-core";

export { getApiCenterBaseUrl, setSignedIn } from "@/lib/api-center/client-core";

const consoleRole = z.enum(["owner", "admin", "developer", "viewer"]);

const managementSessionSchema = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string().optional(),
  role: consoleRole,
  source: z.enum(["local-dev", "google"]),
  organizationIds: z.array(z.string()),
  organizationRoles: z.record(z.string(), consoleRole),
  organizations: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string() })).default([]),
  platformAdmin: z.boolean(),
});

export type ManagementSession = z.infer<typeof managementSessionSchema>;

export async function getManagementSession(): Promise<ManagementSession> {
  const data = await request<unknown>("/api/local/session");
  return z.object({ success: z.boolean(), data: managementSessionSchema }).parse(data).data;
}

export async function signInWithGoogle(credential: string): Promise<ManagementSession> {
  const data = await request<unknown>("/api/local/session", { method: "POST", body: JSON.stringify({ credential }) });
  return z.object({ success: z.boolean(), data: managementSessionSchema }).parse(data).data;
}

export async function signOut(): Promise<void> {
  await request<unknown>("/api/local/session", { method: "DELETE" });
}
