// The correlation ID of the HTTP request being served, for code that has no request object, such as
// a service writing an audit event. RequestDiagnosticsMiddleware sets it for every request.

import { AsyncLocalStorage } from "node:async_hooks";

interface RequestContext {
  correlationId: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

/** Runs `work` (the rest of the request) with this correlation ID. */
export function runWithCorrelationId<T>(correlationId: string, work: () => T): T {
  return storage.run({ correlationId }, work);
}

/** The current request's correlation ID, or undefined outside a request (a script, a timer, a test). */
export function currentCorrelationId(): string | undefined {
  return storage.getStore()?.correlationId;
}
