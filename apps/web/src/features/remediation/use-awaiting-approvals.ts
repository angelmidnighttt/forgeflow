'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '@/features/auth/auth-provider';
import { remediationApi } from './remediation-api';

/** The count is asked again this often while the page is visible. */
const REFRESH_MS = 30_000;

/** Dispatched on window when this tab changed what awaits approval. */
const CHANGED = 'forgeflow:approvals-changed';

/** Has the badge count again now: after this tab proposed, voted or cancelled. */
export function approvalsChanged(): void {
  window.dispatchEvent(new Event(CHANGED));
}

/**
 * How many recommendations of the organization await approval, for the badge of the Approvals
 * section; null while unknown or when `orgId` is null (nothing is asked then).
 */
export function useAwaitingApprovals(orgId: string | null): number | null {
  const { withAccessToken } = useAuth();
  const [state, setState] = useState<{ orgId: string; count: number } | null>(null);

  useEffect(() => {
    if (!orgId) return;
    let stopped = false;
    const check = () => {
      if (document.visibilityState !== 'visible') return;
      void withAccessToken((t) =>
        remediationApi.recommendations(t, orgId, { status: 'awaiting_approval', limit: 1 }),
      )
        .then((page) => {
          if (!stopped) setState({ orgId, count: page.awaitingApproval });
        })
        .catch(() => undefined);
    };
    check();
    const timer = setInterval(check, REFRESH_MS);
    window.addEventListener(CHANGED, check);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener(CHANGED, check);
    };
  }, [withAccessToken, orgId]);

  // Another organization's count is never shown, even before this one's arrives.
  return state && state.orgId === orgId ? state.count : null;
}
