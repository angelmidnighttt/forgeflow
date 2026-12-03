import type { Metadata } from 'next';
import { WorkflowRunView } from '@/features/workflows/components/workflow-run-view';

export const metadata: Metadata = { title: 'Workflow run' };

export default function WorkflowRunPage() {
  return <WorkflowRunView />;
}
