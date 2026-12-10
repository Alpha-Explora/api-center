import { z } from "zod";
import { request } from "@/lib/api-center/client-core";

const deploymentInfoSchema = z.object({
  environment: z.object({ label: z.string(), isLive: z.boolean() }),
  hasPlatformSecret: z.boolean(),
  apiCenterBaseUrl: z.string(),
  publicApiCenterBaseUrl: z.string(),
  googleCloudProject: z.string().nullable(),
});

export type DeploymentInfo = z.infer<typeof deploymentInfoSchema>;

/** How this console deployment reaches the gateway (platform operators only). */
export async function loadDeploymentInfo(): Promise<DeploymentInfo> {
  const result = await request<unknown>("/api/local/deployment");
  return z.object({ data: deploymentInfoSchema }).parse(result).data;
}
