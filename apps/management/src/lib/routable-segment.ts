/**
 * Characters a value may have to travel as one path segment through the console's control-plane proxy
 * (/api/local/control-plane/...). The proxy refuses anything else, so the pages check with the same rule
 * before offering an action. Plus-addressed emails (jane+ops@acme.example) and E.164 phone numbers fit;
 * the gateway's member routes accept both.
 */
export const ROUTABLE_SEGMENT = /^[A-Za-z0-9_.@+-]{1,320}$/;

/** Whether the proxy can route this value as a path segment (never "." or ".."). */
export function isRoutableSegment(value: string): boolean {
  return ROUTABLE_SEGMENT.test(value) && !/^\.+$/.test(value);
}
