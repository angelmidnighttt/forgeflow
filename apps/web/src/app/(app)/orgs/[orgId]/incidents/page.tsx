import type { Metadata } from 'next';
import { IncidentsView } from '@/features/incidents/components/incidents-view';

export const metadata: Metadata = { title: 'Incident' };

export default function IncidentsPage() {
  return <IncidentsView />;
}
