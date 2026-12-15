import React from 'react';
import { notFound } from 'next/navigation';
import { serverApiFetch } from '@/lib/server-api';
import { AdminOrderDetailClient } from './AdminOrderDetailClient';

export const revalidate = 0;

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function AdminOrderDetailPage({ params }: PageProps) {
  const { id } = await params;

  let order: any = null;
  let bankSetting: any = null;

  const res = await serverApiFetch<{ success: boolean; order?: any; bankSetting?: any }>(
    `/api/admin/orders/${encodeURIComponent(id)}`
  );
  if (res.ok && res.data?.order) {
    order = res.data.order;
    bankSetting = res.data.bankSetting || null;
  }

  if (!order) {
    notFound();
  }

  return <AdminOrderDetailClient order={order} bankSetting={bankSetting} />;
}
