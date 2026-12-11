let signedIn = false;
let sessionEpoch = 0;
let onSessionRejected: (() => void) | undefined;

export function setSignedIn(value: boolean) {
  signedIn = value;
  sessionEpoch += 1;
}

export function setSessionRejectedHandler(handler: (() => void) | undefined) {
  onSessionRejected = handler;
}

export async function localApiRequest<T>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const sentSignedIn = signedIn;
  const sentEpoch = sessionEpoch;
  let response: Response;
  try {
    response = await fetch(resolveFetchUrl(path), {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(init?.headers ?? {}),
      },
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError("The console could not reach APICenter. Check your connection.", 0, "NETWORK_ERROR");
  }

  if (!response.ok) {
    const body = await response.text();
    if (response.status === 401 && sentSignedIn && sentEpoch === sessionEpoch && path.startsWith("/api/")) onSessionRejected?.();
    const { code, details } = errorFields(body);
    throw new ApiError(formatRequestError(response.status, body), response.status, code, retryAfter(response), details);
  }

  return response.json() as Promise<T>;
}

export const request = localApiRequest;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryAfterSeconds?: number,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function retryAfter(response: Response): number | undefined {
  const value = Number(response.headers.get("retry-after"));
  return Number.isFinite(value) && value >= 0 && response.headers.has("retry-after") ? value : undefined;
}

function errorFields(body: string): { code?: string; details?: unknown } {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown; details?: unknown } };
    return { code: typeof parsed.error?.code === "string" ? parsed.error.code : undefined, details: parsed.error?.details };
  } catch {
    return {};
  }
}

export function withQuery(path: string, params: URLSearchParams) {
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

export function getApiCenterBaseUrl() {
  return (
    process.env.NEXT_PUBLIC_API_CENTER_BASE_URL ??
    "https://api.apicenter.itsandbox.site"
  ).replace(/\/$/, "");
}

function resolveFetchUrl(path: string) {
  if (!path.startsWith("/") || typeof window !== "undefined") {
    return path;
  }

  const baseUrl = process.env.MANAGEMENT_PUBLIC_BASE_URL ?? "http://localhost:3000";

  return new URL(path, baseUrl).toString();
}

function formatRequestError(status: number, body: string) {
  if (!body) {
    return `Request failed with HTTP ${status}`;
  }

  try {
    const parsed = JSON.parse(body) as {
      error?: unknown;
      message?: unknown;
    };
    const nestedMessage =
      typeof parsed.error === "object" &&
      parsed.error !== null &&
      "message" in parsed.error
        ? (parsed.error as { message?: unknown }).message
        : undefined;
    for (const message of [nestedMessage, parsed.error, parsed.message]) {
      if (typeof message === "string" && message.trim()) {
        return message;
      }
    }
  } catch {
  }

  return `Request failed with HTTP ${status}`;
}
