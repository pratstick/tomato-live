import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance } from 'fastify';
import { env } from './config/env.js';
import { checkDb } from './db/pool.js';
import { rateLimitHook } from './middleware/rateLimit.js';
import { authRoutes } from './modules/auth/routes.js';
import { dispatchRoutes } from './modules/dispatch/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { locationRoutes } from './modules/locations/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';
import { checkRedis } from './redis/client.js';
import { errorHandler } from './utils/errors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: env.NODE_ENV !== 'test',
    trustProxy: true,
  });

  app.setErrorHandler(errorHandler);

  // Gracefully allow POST endpoints (e.g. offer accept) called with Content-Type: application/json and empty body
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const raw = typeof body === 'string' ? body.trim() : '';
    if (!raw) return done(null, {});
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  // OpenAPI docs at /docs (and raw JSON at /openapi.json)
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        description:
          'Real-time order dispatch, high-frequency rider tracking, signed payment webhooks, and grounded Gemini AI support.',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  // Serve the zero-build Live Ops Console locally (Vercel serves public/ via CDN in prod)
  if (!process.env.VERCEL) {
    await app.register(fastifyStatic, {
      root: path.resolve(__dirname, '..', 'public'),
      prefix: '/',
    });
  }

  // Bonus: Redis rate limiter
  app.addHook('preHandler', rateLimitHook);

  // Health endpoint
  app.get('/health', { schema: { tags: ['System'], summary: 'Health check' } }, async () => {
    const [dbOk, redisOk] = await Promise.all([checkDb(), checkRedis()]);
    return {
      status: dbOk && redisOk ? 'ok' : 'degraded',
      db: dbOk ? 'ok' : 'error',
      redis: redisOk ? 'ok' : 'error',
      queue: env.QSTASH_TOKEN ? 'qstash' : 'local_async',
      eval_hooks: env.ENABLE_EVAL_HOOKS,
      timestamp: new Date().toISOString(),
    };
  });

  // Core API modules
  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(locationRoutes);
  await app.register(dispatchRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);
  await app.register(evalRoutes);

  return app;
}
