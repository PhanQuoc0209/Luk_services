import React from 'react';
import { serverApiFetch } from '@/lib/server-api';
import { requireAdmin } from '@/lib/auth';
import { AdminServicesClient } from './AdminServicesClient';

export const revalidate = 0;

export default async function AdminServicesPage() {
  await requireAdmin();

  let services: any[] = [];
  const res = await serverApiFetch<{ success: boolean; services?: any[] }>('/api/admin/services');
  if (res.ok && res.data?.services) {
    services = res.data.services;
  }

  return <AdminServicesClient initialServices={services as any} />;
}
