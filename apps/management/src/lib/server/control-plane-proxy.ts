import "server-only";
import { isRoutableSegment } from "../routable-segment";
import { apiCenterAdminRequest } from "./api-center-admin";
import { authenticateConsoleRequest, isSameOriginRequest } from "./require-management-session";
import { sessionErrorResponse } from "./session-error-response";

const ROOTS = new Set(["capabilities", "plans", "organizations", "approvals"]);
const METHODS_WITH_BODY = new Set(["POST", "PUT", "PATCH"]);
const PLATFORM_ROOTS = new Set(["audit-events", "feature-requests", "payouts", "platform"]);

export type ControlPlaneProxyDependencies = {
  authenticate?: (request: Request) => ReturnType<typeof authenticateConsoleRequest>;
  forward?: typeof apiCenterAdminRequest;
};

export async function proxyControlPlane(
  request: Request,
  segments: string[],
  dependencies: ControlPlaneProxyDependencies = {},
): Promise<Response> {
  const authenticate = dependencies.authenticate ?? ((incoming: Request) => authenticateConsoleRequest(incoming));
  const forward = dependencies.forward ?? apiCenterAdminRequest;

  if (
    segments.length === 0 ||
    !(ROOTS.has(segments[0]) || PLATFORM_ROOTS.has(segments[0])) ||
    !segments.every(isRoutableSegment)
  ) {
    return Response.json({ success: false, error: "Unknown control-plane path" }, { status: 404 });
  }

  if (!isSameOriginRequest(request)) {
    return Response.json({ success: false, error: { code: "FORBIDDEN_ORIGIN", message: "Request did not come from this console." } }, { status: 403 });
  }
  let gatewayHeaders: Record<string, string>;
  try {
    gatewayHeaders = (await authenticate(request)).gatewayHeaders;
  } catch (error) {
    return sessionErrorResponse(error);
  }

  const search = new URL(request.url).search;
  const method = request.method.toUpperCase();
  const path = `/api/v1/admin/control-plane/${segments.map(encodeURIComponent).join("/")}${search}`;
  return forward(path, {
    method,
    ...(METHODS_WITH_BODY.has(method) ? { body: await request.text() } : {}),
    headers: gatewayHeaders,
    timeoutMs: 20_000,
  });
}
