import type { Metadata } from 'next';
import { RecommendationView } from '@/features/remediation/components/recommendation-view';

export const metadata: Metadata = { title: 'Đề xuất khắc phục' };

export default function RecommendationPage() {
  return <RecommendationView />;
}
