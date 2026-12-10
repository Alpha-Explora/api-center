import type { Request, Response } from 'express';
import { fail, ok } from '@apicenter/runtime';
import { GauthVerifyTokenRequest } from '@alpha-explora/apicenter-contracts';
import { VerifyTokenContext } from './verify-token.service';
import { readRequestProject, type RequestProject } from '../../shared/request-project';
import { isGauthError } from '../../shared/google-provider';

type VerifyTokenHandlerService = {
  execute(input: GauthVerifyTokenRequest, context: VerifyTokenContext): Promise<unknown>;
};

/**
 * The project and environment come from the gateway's signed context, like every other gauth route; production
 * refuses a request without one. Never accept project, environment, or audience in the body.
 */
export function createVerifyTokenRouteHandler(
  service: VerifyTokenHandlerService,
  readProject: (req: Request) => RequestProject = (req) => readRequestProject(req),
) {
  return async (req: Request, res: Response): Promise<void> => {
    const project = readProject(req);
    if (!project.ok) {
      fail(res, project.status, project.code, project.message);
      return;
    }
    try {
      const result = await service.execute(req.body as GauthVerifyTokenRequest, {
        projectId: project.projectId,
        environment: project.environment,
      });
      ok(res, result);
    } catch (err) {
      if (isGauthError(err)) {
        fail(res, err.status, err.code, err.message);
      } else {
        fail(res, 500, 'GAUTH_VERIFICATION_FAILED', 'Google ID token verification could not be completed.');
      }
    }
  };
}
