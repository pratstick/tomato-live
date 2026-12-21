import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import 'dotenv/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function migrate() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString || connectionString.includes('user:password@host')) {
    console.log('Skipping migration: DATABASE_URL is not configured.');
    return;
  }

  const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 15_000 });
  try {
    const sqlPath = path.join(__dirname, 'migrations', '001_init.sql');
    const sql = await fs.readFile(sqlPath, 'utf-8');
    await pool.query(sql);
    console.log('Migration 001_init.sql applied successfully.');
  } finally {
    await pool.end();
  }
}

migrate().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
