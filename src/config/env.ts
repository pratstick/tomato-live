import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  PUBLIC_BASE_URL: z.string().url().optional(),

  JWT_SECRET: z.string().min(12).default('tomato-live-dev-jwt-secret-change-me'),
  JWT_EXPIRES_IN: z.string().default('7d'),

  DATABASE_URL: z.string().min(1).default('postgresql://postgres:postgres@localhost:5432/tomato'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  QSTASH_TOKEN: z.string().optional().default(''),
  QSTASH_CURRENT_SIGNING_KEY: z.string().optional().default(''),
  QSTASH_NEXT_SIGNING_KEY: z.string().optional().default(''),

  PAYMENT_WEBHOOK_SECRET: z.string().default('whsec_aiopen_r2_test'),
  PAYMENT_WEBHOOK_MAX_SKEW_SEC: z.coerce.number().int().positive().default(300),

  ENABLE_EVAL_HOOKS: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),

  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().default('gemini-2.0-flash'),

  OFFER_TIMEOUT_SEC: z.coerce.number().int().positive().default(30),
  RIDER_OFFLINE_SEC: z.coerce.number().int().positive().default(60),
  DISPATCH_BASE_RADIUS_KM: z.coerce.number().positive().default(3),
  DISPATCH_MAX_RADIUS_KM: z.coerce.number().positive().default(12),
  BATCH_MAX_DETOUR_KM: z.coerce.number().positive().default(2.0),

  RATE_LIMIT_ENABLED: z
    .string()
    .optional()
    .default('true')
    .transform((v) => v !== 'false' && v !== '0'),
  RATE_LIMIT_WINDOW_SEC: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(120),
});

export const env = envSchema.parse(process.env);
export type Env = typeof env;

export function getPublicBaseUrl(fallbackHost?: string): string {
  if (env.PUBLIC_BASE_URL) return env.PUBLIC_BASE_URL.replace(/\/$/, '');
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  if (fallbackHost) return `http://${fallbackHost}`;
  return `http://localhost:${env.PORT}`;
}
