import type { Metadata } from 'next';
import { IncidentView } from '@/features/incidents/components/incident-view';

export const metadata: Metadata = { title: 'Incident' };

export default function IncidentPage() {
  return <IncidentView />;
}
