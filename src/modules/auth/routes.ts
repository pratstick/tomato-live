import bcrypt from 'bcryptjs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTx } from '../../db/pool.js';
import { requireAuth, signToken } from '../../middleware/auth.js';
import { AppError } from '../../utils/errors.js';

const registerSchema = z.object({
  name: z.string().min(1).max(120),
  email: z.string().email(),
  password: z.string().min(6).max(128),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']).default('customer'),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/register', { schema: { tags: ['Auth'], summary: 'Register user and return JWT' } }, async (req, reply) => {
    const body = registerSchema.parse(req.body);
    const passwordHash = await bcrypt.hash(body.password, 10);

    const result = await withTx(async (client) => {
      const existing = await client.query('SELECT id FROM users WHERE email = $1', [body.email.toLowerCase()]);
      if (existing.rowCount && existing.rowCount > 0) {
        throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
      }

      const { rows: [user] } = await client.query(
        'INSERT INTO users (role, name, email, password_hash) VALUES ($1, $2, $3, $4) RETURNING id, role, name, email',
        [body.role, body.name, body.email.toLowerCase(), passwordHash],
      );

      let restaurantId: string | undefined;
      let riderId: string | undefined;

      if (body.role === 'restaurant') {
        const { rows: [rest] } = await client.query(
          'INSERT INTO restaurants (owner_user_id, name, lat, lng) VALUES ($1, $2, $3, $4) RETURNING id',
          [user.id, body.name, body.lat ?? 12.9716, body.lng ?? 77.5946],
        );
        restaurantId = rest.id;
      } else if (body.role === 'rider') {
        const { rows: [rider] } = await client.query(
          'INSERT INTO riders (user_id, capacity, status) VALUES ($1, $2, $3) RETURNING id',
          [user.id, body.capacity ?? 2, 'OFFLINE'],
        );
        riderId = rider.id;
      }

      return { user, restaurantId, riderId };
    });

    const token = signToken({
      sub: result.user.id,
      role: result.user.role,
      restaurant_id: result.restaurantId,
      rider_id: result.riderId,
    });

    return reply.status(201).send({
      token,
      user: {
        ...result.user,
        restaurant_id: result.restaurantId,
        rider_id: result.riderId,
      },
    });
  });

  app.post('/api/auth/login', { schema: { tags: ['Auth'], summary: 'Login and return JWT' } }, async (req) => {
    const body = loginSchema.parse(req.body);
    const { rows: [user] } = await (await import('../../db/pool.js')).pool.query(
      `SELECT u.id, u.role, u.name, u.email, u.password_hash,
              r.id AS restaurant_id, ri.id AS rider_id
       FROM users u
       LEFT JOIN restaurants r ON r.owner_user_id = u.id
       LEFT JOIN riders ri ON ri.user_id = u.id
       WHERE u.email = $1`,
      [body.email.toLowerCase()],
    );

    if (!user || !user.password_hash) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const ok = await bcrypt.compare(body.password, user.password_hash);
    if (!ok) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const token = signToken({
      sub: user.id,
      role: user.role,
      restaurant_id: user.restaurant_id ?? undefined,
      rider_id: user.rider_id ?? undefined,
    });

    return {
      token,
      user: {
        id: user.id,
        role: user.role,
        name: user.name,
        email: user.email,
        restaurant_id: user.restaurant_id ?? undefined,
        rider_id: user.rider_id ?? undefined,
      },
    };
  });

  app.get('/api/auth/me', { preHandler: [requireAuth], schema: { tags: ['Auth'], summary: 'Current authenticated user' } }, async (req) => {
    return { user: req.authUser };
  });
}
