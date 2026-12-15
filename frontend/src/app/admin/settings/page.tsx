import React from 'react';
import { serverApiFetch } from '@/lib/server-api';
import { AdminSettingsClient } from './AdminSettingsClient';

export const revalidate = 0;

export default async function AdminSettingsPage() {
  let setting: any = null;
  const res = await serverApiFetch<{ success: boolean; setting?: any }>('/api/admin/settings');
  if (res.ok && res.data?.setting) {
    setting = res.data.setting;
  }

  return <AdminSettingsClient initialSetting={setting} />;
}
