import React from 'react';
import { serverApiFetch } from '@/lib/server-api';
import { getFallbackServices } from '@/lib/fallback-data';
import { ServiceSection } from '@/components/home/ServiceSection';

export const revalidate = 0;

interface ServicesPageProps {
  searchParams: Promise<{ q?: string; cat?: string }>;
}

export default async function ServicesPage({ searchParams }: ServicesPageProps) {
  const { q, cat } = await searchParams;

  let services: any[] = [];

  const params = new URLSearchParams();
  if (q && q.trim()) params.set('q', q.trim());
  if (cat && cat !== 'ALL') params.set('cat', cat);
  const queryString = params.toString();

  const res = await serverApiFetch<{ success: boolean; services?: any[] }>(
    `/api/services${queryString ? `?${queryString}` : ''}`
  );

  if (res.ok && res.data?.services) {
    services = res.data.services;
  } else {
    // Filter fallback catalog when Express API is unreachable
    let fallback = getFallbackServices(cat);
    if (q && q.trim()) {
      const lower = q.trim().toLowerCase();
      fallback = fallback.filter(
        (s) =>
          s.title.toLowerCase().includes(lower) ||
          s.shortDescription.toLowerCase().includes(lower) ||
          s.description.toLowerCase().includes(lower)
      );
    }
    services = fallback;
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8 space-y-6">
      <div className="border-b border-luk-border pb-4">
        <h1 className="text-xl font-bold text-white">Tất cả dịch vụ LUK Services</h1>
        <p className="text-xs text-luk-muted mt-1">
          {q ? `Kết quả tìm kiếm cho "${q}" (${services.length} dịch vụ)` : 'Khám phá giải pháp học tập, thiết kế và truyền thông chất lượng cao cho sinh viên'}
        </p>
      </div>

      <ServiceSection initialServices={services} />
    </div>
  );
}
