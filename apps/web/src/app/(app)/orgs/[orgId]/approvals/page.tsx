import type { Metadata } from 'next';
import { ApprovalsView } from '@/features/remediation/components/approvals-view';

export const metadata: Metadata = { title: 'Phê duyệt' };

export default function ApprovalsPage() {
  return <ApprovalsView />;
}
