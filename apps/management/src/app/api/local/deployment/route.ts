import { getManagementEnvironment } from "@/lib/management-environment";
import { requirePlatformAdministrator } from "@/lib/server/organization-access";
import { sessionErrorResponse } from "@/lib/server/session-error-response";

/**
 * How this console deployment reaches the gateway, for platform operators only. It is served from here,
 * behind the platform check, rather than rendered into the Settings page, whose server output every
 * visitor receives whether or not they are signed in.
 */
export async function GET(request: Request) {
  try {
    await requirePlatformAdministrator(request);
  } catch (error) {
    return sessionErrorResponse(error);
  }
  const environment = getManagementEnvironment();
  return Response.json({
    success: true,
    data: {
      environment: { label: environment.label, isLive: environment.isLive },
      hasPlatformSecret: Boolean(process.env.API_CENTER_PLATFORM_ADMIN_SECRET?.trim()),
      apiCenterBaseUrl: process.env.API_CENTER_BASE_URL ?? "https://api.apicenter.itsandbox.site",
      publicApiCenterBaseUrl: process.env.NEXT_PUBLIC_API_CENTER_BASE_URL ?? "https://api.apicenter.itsandbox.site",
      googleCloudProject:
        process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCP_PROJECT_ID ?? process.env.API_CENTER_GCP_PROJECT_ID ?? process.env.GCLOUD_PROJECT ?? null,
    },
  });
}
