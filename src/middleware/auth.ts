import type { FastifyReply, FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';

export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthUser {
  sub: string; // user_id
  role: UserRole;
  rider_id?: string;
  restaurant_id?: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}

export function signToken(payload: AuthUser): string {
  return jwt.sign(payload, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] });
}

export function verifyToken(token: string): AuthUser {
  try {
    return jwt.verify(token, env.JWT_SECRET) as AuthUser;
  } catch {
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired authentication token');
  }
}

function extractToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7).trim();
  const q = req.query as Record<string, unknown> | undefined;
  // Support ?token=... for browser EventSource SSE connections
  if (typeof q?.token === 'string' && q.token.length > 0) return q.token;
  return null;
}

export async function requireAuth(req: FastifyRequest, _reply: FastifyReply) {
  const token = extractToken(req);
  if (!token) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing Bearer token');
  }
  req.authUser = verifyToken(token);
}

export function requireRole(...roles: UserRole[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    await requireAuth(req, reply);
    if (!req.authUser || !roles.includes(req.authUser.role)) {
      throw new AppError(403, 'FORBIDDEN', `Required role: ${roles.join(' or ')}`);
    }
  };
}
