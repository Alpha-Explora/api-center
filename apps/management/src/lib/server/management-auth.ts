import "server-only";
import { AccessCheckUnavailableError, ManagementAccessError, ManagementAuthError, ManagementConfigError } from "./management-errors";

export type ManagementAuthMode = "local-dev" | "google";
export type ManagementEnvironment = "test" | "live";
export type ManagementRole = "owner" | "admin" | "developer" | "viewer";

export type ManagementSession = {
  userId: string;
  email: string;
  name?: string;
  role: ManagementRole;
  source: ManagementAuthMode;
  organizationIds: string[];
  organizationRoles: Record<string, ManagementRole>;
  organizations: { id: string; slug: string; name: string }[];
  platformAdmin: boolean;
};

export type OrganizationMembership = {
  organizationId: string;
  organizationSlug: string;
  organizationName: string;
  role: ManagementRole;
};

export type MembershipLookup = {
  email: string;
  platformAdmin: boolean;
  memberships: OrganizationMembership[];
  organizations?: Omit<OrganizationMembership, "role">[];
};

export type MembershipLookupFn = (email: string) => Promise<MembershipLookup>;

const ROLE_RANK: Record<ManagementRole, number> = {
  viewer: 1,
  developer: 2,
  admin: 3,
  owner: 4,
};

export type ManagementAuthConfig = {
  mode: ManagementAuthMode;
  environment: ManagementEnvironment;
  publicBaseUrl: string;
  googleClientId?: string;
};

type EnvLike = Record<string, string | undefined>;

export type GoogleClaims = {
  sub?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
};

export type ManagementAuthConfigCheck =
  | { ok: true; config: ManagementAuthConfig }
  | { ok: false; requestedMode: string; error: string };

export function checkManagementAuthConfig(env: EnvLike = process.env): ManagementAuthConfigCheck {
  const environment = (env.MANAGEMENT_ENVIRONMENT ?? "test") as ManagementEnvironment;
  const rawMode = env.MANAGEMENT_AUTH_MODE?.trim();
  const refuse = (error: string) => ({ ok: false as const, requestedMode: rawMode || "unset", error });

  if (environment !== "test" && environment !== "live") {
    return refuse(`Unsupported MANAGEMENT_ENVIRONMENT: ${environment}`);
  }
  if (!rawMode && isDeployedOrLive(env)) {
    return refuse("MANAGEMENT_AUTH_MODE is required outside local test development");
  }
  const mode = (rawMode || "local-dev") as ManagementAuthMode;
  if (mode !== "local-dev" && mode !== "google") {
    return refuse(`Unsupported MANAGEMENT_AUTH_MODE: ${mode}`);
  }
  if (mode === "local-dev" && isDeployedOrLive(env)) {
    return refuse("local-dev management auth is not allowed outside local test development");
  }
  const googleClientId = env.GOOGLE_CLIENT_ID || env.NEXT_PUBLIC_GOOGLE_CLIENT_ID || undefined;
  if (mode === "google" && !googleClientId) {
    return refuse("GOOGLE_CLIENT_ID or NEXT_PUBLIC_GOOGLE_CLIENT_ID is required");
  }

  return {
    ok: true,
    config: {
      mode,
      environment,
      publicBaseUrl: env.MANAGEMENT_PUBLIC_BASE_URL ?? "http://localhost:3000",
      googleClientId,
    },
  };
}

export function getManagementAuthConfig(env: EnvLike = process.env): ManagementAuthConfig {
  const check = checkManagementAuthConfig(env);
  if (!check.ok) throw new ManagementConfigError(check.error);
  return check.config;
}

export function isDeployedOrLive(env: EnvLike = process.env) {
  if ((env.MANAGEMENT_ENVIRONMENT ?? "test") === "live" || Boolean(env.K_SERVICE?.trim())) {
    return true;
  }

  const publicBaseUrl = env.MANAGEMENT_PUBLIC_BASE_URL?.trim();
  if (!publicBaseUrl || publicBaseUrl.includes("<")) {
    return false;
  }

  try {
    const hostname = new URL(publicBaseUrl).hostname.toLowerCase();
    return !["localhost", "127.0.0.1", "::1"].includes(hostname);
  } catch {
    return false;
  }
}

export function createLocalDevSession(): ManagementSession {
  return {
    userId: "local-dev",
    email: "local-dev@api-center.internal",
    name: "Local Developer",
    role: "admin",
    source: "local-dev",
    organizationIds: [],
    organizationRoles: {},
    organizations: [],
    platformAdmin: true,
  };
}

export async function resolveManagementSessionFromGoogleClaims(
  claims: GoogleClaims,
  lookupMemberships: MembershipLookupFn,
): Promise<ManagementSession> {
  if (!claims.email || claims.email_verified !== true) {
    throw new ManagementAuthError("Verified Google email is required");
  }

  const email = claims.email.trim().toLowerCase();
  let lookup: MembershipLookup;
  try {
    lookup = await lookupMemberships(email);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown error";
    throw new AccessCheckUnavailableError(email, reason);
  }

  return sessionFromMembershipLookup(
    { userId: claims.sub ?? email, email, name: claims.name },
    lookup,
  );
}

export function sessionFromMembershipLookup(
  identity: { userId: string; email: string; name?: string },
  lookup: MembershipLookup,
): ManagementSession {
  const organizationIds = lookup.memberships.map((membership) => membership.organizationId);
  const organizationRoles = Object.fromEntries(
    lookup.memberships.map(({ organizationId, role }) => [organizationId, role]),
  );
  const organizations = lookup.memberships.map(({ organizationId, organizationSlug, organizationName }) => ({
    id: organizationId,
    slug: organizationSlug,
    name: organizationName,
  }));
  if (lookup.platformAdmin) {
    for (const { organizationId, organizationSlug, organizationName } of lookup.organizations ?? []) {
      if (!organizations.some((entry) => entry.id === organizationId)) {
        organizations.push({ id: organizationId, slug: organizationSlug, name: organizationName });
      }
    }
  }

  if (lookup.platformAdmin) {
    return { ...identity, role: "admin", source: "google", platformAdmin: true, organizationIds, organizationRoles, organizations };
  }

  const role = highestRole(lookup.memberships.map((membership) => membership.role));
  if (!role) {
    throw ManagementAccessError.noOrganizationAccess();
  }

  return { ...identity, role, source: "google", platformAdmin: false, organizationIds, organizationRoles, organizations };
}

function highestRole(roles: ManagementRole[]): ManagementRole | undefined {
  return roles.reduce<ManagementRole | undefined>(
    (best, role) => (!best || ROLE_RANK[role] > ROLE_RANK[best] ? role : best),
    undefined,
  );
}
