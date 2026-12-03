import type { Metadata } from 'next';
import { WorkflowRunsView } from '@/features/workflows/components/workflow-runs-view';

export const metadata: Metadata = { title: 'Workflow' };

export default function WorkflowsPage() {
  return <WorkflowRunsView />;
}
