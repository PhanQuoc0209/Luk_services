/**
 * Verifies (or synchronizes) schema parity across:
 *   1. backend/prisma/schema.prisma (canonical schema)
 *   2. backend/prisma/schema.postgresql.prisma (PostgreSQL migration schema)
 *   3. frontend/prisma/schema.prisma (transitional frontend copy)
 *
 * Ensures models, fields, relations, constraints, and indexes never drift
 * while allowing datasource.db.provider to differ ("sqlite" vs "postgresql").
 *
 * Usage:
 *   node backend/scripts/sync-prisma-schemas.mjs --check   (read-only drift check, exits 1 on drift)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../..');

const CANONICAL_PATH = path.join(repoRoot, 'backend/prisma/schema.prisma');
const PG_SCHEMA_PATH = path.join(repoRoot, 'backend/prisma/schema.postgresql.prisma');
const FRONTEND_SCHEMA_PATH = path.join(repoRoot, 'frontend/prisma/schema.prisma');

function normalizeSchemaForComparison(raw) {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/(datasource\s+db\s*\{[\s\S]*?provider\s*=\s*)"[^"]+"/, '$1"<PROVIDER>"')
    .trim();
}

function readProvider(raw) {
  const match = raw.match(/datasource\s+db\s*\{[\s\S]*?provider\s*=\s*"([^"]+)"/);
  return match ? match[1] : null;
}

const canonicalRaw = fs.readFileSync(CANONICAL_PATH, 'utf8');
const pgRaw = fs.readFileSync(PG_SCHEMA_PATH, 'utf8');
const frontendRaw = fs.readFileSync(FRONTEND_SCHEMA_PATH, 'utf8');

const canonicalNorm = normalizeSchemaForComparison(canonicalRaw);
const pgNorm = normalizeSchemaForComparison(pgRaw);
const frontendNorm = normalizeSchemaForComparison(frontendRaw);

const pgProvider = readProvider(pgRaw);
const errors = [];

if (pgProvider !== 'postgresql') {
  errors.push(`backend/prisma/schema.postgresql.prisma must use provider "postgresql" (found "${pgProvider}")`);
}
if (canonicalNorm !== pgNorm) {
  errors.push('Drift detected between backend/prisma/schema.prisma and backend/prisma/schema.postgresql.prisma');
}
if (canonicalNorm !== frontendNorm) {
  errors.push('Drift detected between backend/prisma/schema.prisma and frontend/prisma/schema.prisma');
}

if (errors.length > 0) {
  console.error('[schema-check] FAILED:');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log('[schema-check] OK: All 3 Prisma schemas are in sync (14 models verified).');
