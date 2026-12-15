import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, '../..');
const SQLITE_SCHEMA_PATH = path.join(BACKEND_ROOT, 'prisma', 'schema.prisma');

/**
 * Authoritative 11 active services matching backend/scripts/seed.mjs and
 * frontend/src/lib/fallback-data.ts across all 4 core LUK Services categories,
 * plus 1 inactive service to verify active-only catalog filtering.
 */
export const TEST_FIXTURE_SERVICES = [
  { title: 'Edit video Project nhóm', slug: 'edit-video-project-nhom', category: 'VIDEO_EDITING', startingPrice: 150000, isActive: true, isFeatured: true, isPopular: true, sortOrder: 1 },
  { title: 'Edit Video Project cá nhân (Check2)', slug: 'edit-video-project-ca-nhan', category: 'VIDEO_EDITING', startingPrice: 150000, isActive: true, isFeatured: true, isPopular: true, sortOrder: 2 },
  { title: 'Edit video Debate', slug: 'edit-video-debate', category: 'VIDEO_EDITING', startingPrice: 450000, isActive: true, isFeatured: true, isPopular: false, sortOrder: 3 },
  { title: 'Edit MV presentation', slug: 'edit-mv-presentation', category: 'VIDEO_EDITING', startingPrice: 150000, isActive: true, isFeatured: true, isPopular: true, sortOrder: 4 },
  { title: 'Edit Slide Project Presentation', slug: 'edit-slide-project-presentation', category: 'SLIDE_DESIGN', startingPrice: 100000, isActive: true, isFeatured: true, isPopular: true, sortOrder: 5 },
  { title: 'Edit Slide debate', slug: 'edit-slide-debate', category: 'SLIDE_DESIGN', startingPrice: 250000, isActive: true, isFeatured: true, isPopular: true, sortOrder: 6 },
  { title: 'Edit transcript project nhóm', slug: 'edit-transcript-project-nhom', category: 'TRANSCRIPT_EDITING', startingPrice: 50000, isActive: true, isFeatured: true, isPopular: true, sortOrder: 7 },
  { title: 'Edit transcript check 2', slug: 'edit-transcript-check-2', category: 'TRANSCRIPT_EDITING', startingPrice: 50000, isActive: true, isFeatured: true, isPopular: true, sortOrder: 8 },
  { title: 'Viết kịch bản thuyết trình', slug: 'viet-kich-ban-thuyet-trinh', category: 'TRANSCRIPT_EDITING', startingPrice: 50000, isActive: true, isFeatured: true, isPopular: true, sortOrder: 9 },
  { title: 'Debate Evidence', slug: 'debate-evidence', category: 'DEBATE_RESOURCES', startingPrice: 50000, isActive: true, isFeatured: true, isPopular: true, sortOrder: 10 },
  { title: 'Debate Solution', slug: 'debate-solution', category: 'DEBATE_RESOURCES', startingPrice: 50000, isActive: true, isFeatured: true, isPopular: true, sortOrder: 11 },
  { title: 'Archived Legacy Service', slug: 'archived-legacy-service', category: 'OTHER', startingPrice: 99000, isActive: false, isFeatured: false, isPopular: false, sortOrder: 99 },
];

/**
 * Creates a completely isolated, disposable SQLite database in os.tmpdir(),
 * initializes it from backend/prisma/schema.prisma, sets process.env.DATABASE_URL
 * BEFORE server.mjs is imported, and populates deterministic API test fixtures.
 *
 * Never touches backend/prisma/dev.db or any PostgreSQL database.
 */
export async function setupIsolatedSqliteTestDb() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luk-backend-sqlite-test-'));
  const dbFilePath = path.join(tempDir, `test-${crypto.randomBytes(6).toString('hex')}.db`);
  const databaseUrl = `file:${dbFilePath}`;

  // Push SQLite schema into the disposable temp file only (never touches dev.db)
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  execFileSync(
    npxBin,
    ['prisma', 'db', 'push', '--schema', SQLITE_SCHEMA_PATH, '--skip-generate', '--accept-data-loss'],
    {
      cwd: BACKEND_ROOT,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
      },
      stdio: 'pipe',
      shell: process.platform === 'win32',
    }
  );

  // Bind process.env.DATABASE_URL to the isolated temp DB prior to importing server.mjs
  process.env.DATABASE_URL = databaseUrl;

  const serverModule = await import('../../src/server.mjs');
  const { prisma } = serverModule;

  // Populate deterministic catalog & order tracking fixtures
  let firstServiceId = null;
  for (const svc of TEST_FIXTURE_SERVICES) {
    const created = await prisma.service.create({
      data: {
        ...svc,
        shortDescription: `Test fixture description for ${svc.title}`,
        description: `Detailed test fixture description for ${svc.title}`,
        imageUrl: '/images/test-fixture.jpg',
        isDemo: true,
      },
    });
    if (!firstServiceId) {
      firstServiceId = created.id;
    }
  }

  await prisma.order.create({
    data: {
      orderCode: 'LUK-TEST-TRACK-001',
      guestName: 'Private Customer Name',
      guestEmail: 'private.customer@fptu.edu.vn',
      guestPhone: '0909123456',
      status: 'IN_PROGRESS',
      quotedPrice: 150000,
      depositRequired: 50000,
      generalNotes: 'Private internal note',
      items: {
        create: [
          {
            serviceId: firstServiceId,
            serviceTitleSnapshot: TEST_FIXTURE_SERVICES[0].title,
            unitPriceSnapshot: TEST_FIXTURE_SERVICES[0].startingPrice,
            quantity: 1,
          },
        ],
      },
    },
  });

  async function cleanup() {
    try {
      await prisma.$disconnect();
    } catch {
      // ignore disconnect errors during teardown
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore Windows transient file-handle cleanup errors
    }
  }

  return {
    ...serverModule,
    tempDir,
    dbFilePath,
    databaseUrl,
    cleanup,
  };
}
