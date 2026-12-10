const { RuntimeContextError, loadRuntimeContextKeys, verifyRuntimeContext } = require('./runtimeContext');
const { fail } = require('./app');

const RUNTIME_CONTEXT_HEADER = 'X-APICenter-Context';

const LOCAL_CALLER = Object.freeze({
  tribeId: 'local',
  projectId: 'local',
  serviceId: 'local',
  environment: 'test',
  model: 'local',
});

class SharedServiceCallerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SharedServiceCallerError';
  }
}

function headerValue(req, name) {
  const raw = typeof req.get === 'function' ? req.get(name) : req.headers?.[name.toLowerCase()];
  return typeof raw === 'string' ? raw.trim() : '';
}

let cachedKeys;
function defaultContextKeys() {
  if (!cachedKeys) cachedKeys = loadRuntimeContextKeys();
  return cachedKeys;
}

function readRuntimeApplicationContext(req, options = {}) {
  const { runtimeAudience, contextKeys, now } = options;
  const signedContext = headerValue(req, RUNTIME_CONTEXT_HEADER);
  if (!signedContext) return undefined;
  try {
    return verifyRuntimeContext(signedContext, {
      audience: runtimeAudience,
      keys: contextKeys ?? defaultContextKeys(),
      ...(now === undefined ? {} : { now }),
    });
  } catch (error) {
    const reason = error instanceof RuntimeContextError ? error.message : 'Runtime context could not be verified';
    throw new SharedServiceCallerError(reason);
  }
}

function readSharedServiceCaller(req, options = {}) {
  const { production = process.env.NODE_ENV === 'production' } = options;
  const context = readRuntimeApplicationContext(req, options);
  if (!context) {
    if (production) throw new SharedServiceCallerError('A signed APICenter runtime context is required');
    return { ...LOCAL_CALLER };
  }
  return {
    tribeId: context.ownerGroupId,
    projectId: context.ownerProjectId,
    serviceId: context.applicationId,
    environment: context.environmentKind,
    model: 'application',
    organizationId: context.organizationId,
    environmentId: context.environmentId,
    applicationId: context.applicationId,
    action: context.action,
    requestId: context.requestId,
    suppressDelivery: context.suppressDelivery === true,
    ...(context.projectName ? { projectName: context.projectName } : {}),
  };
}

function requireSharedServiceCaller(req, res, options = {}) {
  try {
    return readSharedServiceCaller(req, options);
  } catch (error) {
    fail(res, 403, 'CALLER_CONTEXT_REQUIRED', error instanceof Error ? error.message : 'Caller context is required');
    return null;
  }
}

function callerIdempotencyScope(caller) {
  return { sourceServiceId: caller.serviceId, tribeId: caller.tribeId, environment: caller.environment };
}

function createRuntimeContextGate(runtimeAudience, { production = process.env.NODE_ENV === 'production' } = {}) {
  return (req, res, next) => {
    try {
      const context = readRuntimeApplicationContext(req, { runtimeAudience });
      if (!context && production) throw new SharedServiceCallerError('A signed APICenter runtime context is required');
      req.apicenterApplicationContext = context;
      next();
    } catch (error) {
      res.status(403).json({
        success: false,
        error: { code: 'CALLER_CONTEXT_REQUIRED', message: error instanceof Error ? error.message : 'Runtime context is invalid' },
      });
    }
  };
}

function sameProject(left, right) {
  return left.projectId === right.projectId && left.environment === right.environment;
}

module.exports = {
  SharedServiceCallerError,
  readSharedServiceCaller,
  requireSharedServiceCaller,
  readRuntimeApplicationContext,
  callerIdempotencyScope,
  createRuntimeContextGate,
  sameProject,
  RUNTIME_CONTEXT_HEADER,
};
