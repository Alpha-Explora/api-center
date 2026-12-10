import type { Request } from 'express';
import { readRuntimeApplicationContext } from '@apicenter/runtime';

export const GAUTH_RUNTIME_AUDIENCE = 'apicenter-runtime:gauth';

export type RequestProject =
  | { ok: true; projectId: string | undefined; environment: string | undefined }
  | { ok: false; status: 403; code: 'CALLER_CONTEXT_REQUIRED'; message: string };

export function readRequestProject(req: Request, production = process.env.NODE_ENV === 'production'): RequestProject {
  let context;
  try {
    context = readRuntimeApplicationContext(req, { runtimeAudience: GAUTH_RUNTIME_AUDIENCE });
  } catch (error) {
    return { ok: false, status: 403, code: 'CALLER_CONTEXT_REQUIRED', message: error instanceof Error ? error.message : 'Runtime context is invalid' };
  }
  if (context) return { ok: true, projectId: context.projectId, environment: context.environmentKind };
  if (production) {
    return { ok: false, status: 403, code: 'CALLER_CONTEXT_REQUIRED', message: 'A signed APICenter runtime context is required' };
  }
  return { ok: true, projectId: req.header('X-APICenter-Project-Id'), environment: req.header('X-APICenter-Environment') };
}
