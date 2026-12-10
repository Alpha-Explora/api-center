const { createSharedServiceApp, createSuccessResponse, createFailureResponse, fail, ok } = require('./app');
const { createMemoryCacheStore } = require('./cacheStore');
const { createMemoryIdempotencyStore, createScopedIdempotencyKey } = require('./idempotencyStore');
const { recordProviderMetric } = require('./metrics');
const { ProviderGuardError, createCircuitBreaker, withProviderTimeout } = require('./providerGuard');
const { createMemoryRateLimitStore, recipientRateLimitKey } = require('./rateLimitStore');
const { createSharedIdempotencyStore, createSharedRateLimitStore } = require('./sharedStores');
const { formatSender } = require('./delivery');
const { MessagingProviderError, createSmsSender, createEmailSender, messagingOutcome, logMessagingProviderError } = require('./messaging');
const { createPostgresPool, postgresSsl } = require('./postgres');
const { tokenMatches, requireAdminToken, createAdminTokenGate } = require('./adminToken');
const { idempotencyKeyFor, runIdempotentWrite, sendIdempotentResult } = require('./idempotentWrite');
const { createDeliveryEventsHandler, DELIVERY_EVENTS_TOKEN_HEADER, DELIVERY_EVENTS_TOKEN_ENV } = require('./deliveryEvents');
const { mintId, mintedIdPattern } = require('./ids');
const {
  SharedServiceCallerError,
  readSharedServiceCaller,
  requireSharedServiceCaller,
  readRuntimeApplicationContext,
  callerIdempotencyScope,
  createRuntimeContextGate,
  sameProject,
  RUNTIME_CONTEXT_HEADER,
} = require('./sharedServiceCaller');
const { RuntimeContextError, loadRuntimeContextKeys, verifyRuntimeContext } = require('./runtimeContext');
const smsDestinations = require('./sms-destinations');

module.exports = {
  ...smsDestinations,
  mintId,
  mintedIdPattern,
  ProviderGuardError,
  SharedServiceCallerError,
  createCircuitBreaker,
  readSharedServiceCaller,
  requireSharedServiceCaller,
  readRuntimeApplicationContext,
  callerIdempotencyScope,
  createRuntimeContextGate,
  sameProject,
  RUNTIME_CONTEXT_HEADER,
  RuntimeContextError,
  loadRuntimeContextKeys,
  verifyRuntimeContext,
  createMemoryCacheStore,
  createMemoryIdempotencyStore,
  createScopedIdempotencyKey,
  createMemoryRateLimitStore,
  recipientRateLimitKey,
  createSharedIdempotencyStore,
  createSharedRateLimitStore,
  MessagingProviderError,
  createSmsSender,
  createEmailSender,
  messagingOutcome,
  logMessagingProviderError,
  createPostgresPool,
  postgresSsl,
  tokenMatches,
  requireAdminToken,
  createAdminTokenGate,
  idempotencyKeyFor,
  runIdempotentWrite,
  sendIdempotentResult,
  createDeliveryEventsHandler,
  DELIVERY_EVENTS_TOKEN_HEADER,
  DELIVERY_EVENTS_TOKEN_ENV,
  formatSender,
  createSharedServiceApp,
  createSuccessResponse,
  createFailureResponse,
  fail,
  ok,
  recordProviderMetric,
  withProviderTimeout,
};
