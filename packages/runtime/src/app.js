const express = require('express');

function timestampMeta() {
  return { timestamp: new Date().toISOString() };
}

function createSuccessResponse(data, status = 200) {
  return {
    status,
    body: {
    success: true,
    data,
    meta: timestampMeta(),
    },
  };
}

function createFailureResponse(status, code, message, details) {
  return {
    status,
    body: {
      success: false,
      error: { code, message, ...(details === undefined ? {} : { details }) },
      meta: timestampMeta(),
    },
  };
}

function ok(res, data, status = 200) {
  const response = createSuccessResponse(data, status);
  return res.status(response.status).json(response.body);
}

function fail(res, status, code, message, details) {
  const response = createFailureResponse(status, code, message, details);
  return res.status(response.status).json(response.body);
}

/**
 * The response for a request no route answered, or for an error a route did not handle. Every runtime
 * answers in the shared envelope, never Express's HTML page, and never returns an internal error message.
 */
function finalResponse(serviceId, error) {
  if (error === undefined) return createFailureResponse(404, 'NOT_FOUND', 'No route matches this request');
  const status = Number(error?.status ?? error?.statusCode);
  if (error?.type === 'entity.parse.failed') return createFailureResponse(400, 'INVALID_JSON', 'The request body is not valid JSON');
  if (error?.type === 'entity.too.large') return createFailureResponse(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large');
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return createFailureResponse(status, 'INVALID_REQUEST', 'The request could not be processed');
  }
  console.error(JSON.stringify({
    type: 'apicenter_runtime_unhandled_error',
    serviceId,
    name: error instanceof Error ? error.name : typeof error,
    message: error instanceof Error ? error.message : String(error),
  }));
  return createFailureResponse(500, 'INTERNAL_ERROR', 'The request could not be completed');
}

/**
 * @typedef {(req: import('express').Request, res: import('express').Response, callback?: (error?: unknown) => void) => void} AppHandle
 * @param {import('./index').SharedServiceAppOptions} [options]
 */
function createSharedServiceApp({ serviceId, health = {}, jsonOptions } = /** @type {import('./index').SharedServiceAppOptions} */ ({})) {
  // app.handle is Express's internal dispatcher; its type is not part of @types/express.
  const app = /** @type {import('express').Express & { handle: AppHandle }} */ (express());
  app.use(express.json(jsonOptions));
  app.get('/health', (_req, res) => ok(res, { serviceId, ...health }));

  // Express runs app.handle's callback when the router has nothing left: no route matched, or an error
  // went unhandled. Error middleware would have to be registered after every route; this callback runs
  // last whatever order the runtime registers its routes in. A mounting app passes its own callback.
  const handle = app.handle.bind(app);
  app.handle = (req, res, callback) => handle(req, res, callback ?? ((error) => {
    if (res.headersSent) {
      res.destroy?.();
      return;
    }
    const response = finalResponse(serviceId, error);
    res.status(response.status).json(response.body);
  }));
  return { app, ok, fail };
}

module.exports = { createSharedServiceApp, createSuccessResponse, createFailureResponse, ok, fail };
