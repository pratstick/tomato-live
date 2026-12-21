import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/**
 * Single consistent error format across the entire API:
 * { error: { code, message, details, request_id } }
 */
export function errorHandler(err: FastifyError | Error, req: FastifyRequest, reply: FastifyReply) {
  if (err instanceof AppError) {
    return reply.status(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
        request_id: req.id,
      },
    });
  }

  if (err instanceof ZodError) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request payload',
        details: { issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
        request_id: req.id,
      },
    });
  }

  const fastifyErr = err as FastifyError;
  if (fastifyErr.validation) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: fastifyErr.message,
        details: { validation: fastifyErr.validation },
        request_id: req.id,
      },
    });
  }

  const statusCode = fastifyErr.statusCode && fastifyErr.statusCode >= 400 ? fastifyErr.statusCode : 500;
  if (statusCode >= 500) {
    req.log.error({ err }, 'Unhandled error');
  }

  return reply.status(statusCode).send({
    error: {
      code:
        statusCode === 400
          ? 'VALIDATION_ERROR'
          : statusCode === 404
            ? 'NOT_FOUND'
            : statusCode === 429
              ? 'RATE_LIMITED'
              : 'INTERNAL_ERROR',
      message: statusCode >= 500 ? 'Internal server error' : fastifyErr.message,
      details: {},
      request_id: req.id,
    },
  });
}
