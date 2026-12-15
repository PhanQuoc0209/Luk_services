import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
  });

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;

export function isPostgresDatabaseUrl(url = process.env.DATABASE_URL): boolean {
  const trimmed = url?.trim() || '';
  return trimmed.startsWith('postgresql://') || trimmed.startsWith('postgres://');
}

export function containsInsensitive(value: string): { contains: string; mode?: 'insensitive' } {
  return isPostgresDatabaseUrl()
    ? { contains: value, mode: 'insensitive' }
    : { contains: value };
}
