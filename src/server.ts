import { buildApp } from './app.js';
import { env } from './config/env.js';

async function start() {
  const app = await buildApp();
  await app.listen({ port: env.PORT, host: '0.0.0.0' });
  console.log(`🍅 Tomato Live listening on http://localhost:${env.PORT}`);
  console.log(`📘 OpenAPI docs at http://localhost:${env.PORT}/docs`);
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
