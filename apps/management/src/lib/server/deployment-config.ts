import "server-only";
import { normalizeManagementEnvironment } from "../management-environment";
import { checkManagementAuthConfig, isDeployedOrLive, type ManagementAuthMode } from "./management-auth";

export type DeploymentConfigCheck = {
  /** Deployed (Cloud Run or a public URL) or the live environment: people must sign in with Google. */
  isDeployed: boolean;
  /** The console refuses its sign-in settings; management pages stay closed until they are fixed. */
  blocked: boolean;
  /** Why the sign-in settings are refused, when they are. */
  blockedReason?: string;
  /** The mode the console runs with, or the refused value of MANAGEMENT_AUTH_MODE ("unset" when missing). */
  authMode: ManagementAuthMode | string;
  /** The Google client ID the sign-in button uses, when the mode is google. */
  googleClientId?: string;
  managementEnvironment: "local" | "test" | "live";
  publicBaseUrl: string;
  apiCenterBaseUrl: string;
  requiredEnv: string[];
  missingEnv: string[];
};

type EnvLike = Record<string, string | undefined>;

const REQUIRED_BASE_ENV = [
  "API_CENTER_BASE_URL",
  "API_CENTER_PLATFORM_ADMIN_SECRET",
  "NEXT_PUBLIC_API_CENTER_BASE_URL",
  "MANAGEMENT_AUTH_MODE",
  "MANAGEMENT_ENVIRONMENT",
  "NEXT_PUBLIC_MANAGEMENT_ENV",
];
const REQUIRED_GOOGLE_ENV = ["NEXT_PUBLIC_GOOGLE_CLIENT_ID"];
const REQUIRED_DEPLOYED_ENV = ["MANAGEMENT_PUBLIC_BASE_URL"];

/**
 * What the management layout needs to know about this deployment. The auth mode and whether it is allowed
 * come from checkManagementAuthConfig, the same decision every /api/local route makes, so the pages and the
 * routes can never disagree about how people sign in.
 */
export function getDeploymentConfigCheck(env: EnvLike = process.env): DeploymentConfigCheck {
  const auth = checkManagementAuthConfig(env);
  const isDeployed = isDeployedOrLive(env);
  const authMode = auth.ok ? auth.config.mode : auth.requestedMode;
  const requiredEnv = [
    ...REQUIRED_BASE_ENV,
    ...(authMode === "google" ? REQUIRED_GOOGLE_ENV : []),
    ...(isDeployed ? REQUIRED_DEPLOYED_ENV : []),
  ];
  return {
    isDeployed,
    blocked: !auth.ok,
    ...(auth.ok ? {} : { blockedReason: auth.error }),
    authMode,
    ...(auth.ok && auth.config.googleClientId ? { googleClientId: auth.config.googleClientId } : {}),
    managementEnvironment: normalizeManagementEnvironment(
      env.MANAGEMENT_ENVIRONMENT || env.MANAGEMENT_ENV || env.NEXT_PUBLIC_MANAGEMENT_ENV || env.APP_ENV,
    ).key,
    publicBaseUrl: trim(env.MANAGEMENT_PUBLIC_BASE_URL),
    apiCenterBaseUrl: trim(env.API_CENTER_BASE_URL),
    requiredEnv,
    missingEnv: requiredEnv.filter((key) => !trim(env[key])),
  };
}

function trim(value: string | undefined) {
  return value?.trim() ?? "";
}
