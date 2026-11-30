import type { Metadata } from 'next';
import { AlertingView } from '@/features/incidents/components/alerting-view';

export const metadata: Metadata = { title: 'Cảnh báo' };

export default function AlertingPage() {
  return <AlertingView />;
}
