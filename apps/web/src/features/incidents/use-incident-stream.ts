'use client';

import {
  ErrorCode,
  streamIncidentEventSchema,
  type StreamIncidentEvent,
} from '@forgeflow/contracts';
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '@/features/auth/auth-provider';
import { ApiError } from '@/lib/api-client';
import { parseServerSentEvents } from './sse';

export type StreamStatus = 'connecting' | 'live' | 'offline';

const MAX_BACKOFF_MS = 30_000;

interface Handlers {
  /** An incident of the organization was opened or changed. */
  onIncident: (event: StreamIncidentEvent) => void;
  /** The stream came back after a break: changes may have been missed, so reload. */
  onResync?: () => void;
}

/**
 * Live incident changes of the organization (GET …/stream, Server-Sent Events). Read with fetch
 * because the access token goes in a header, which EventSource cannot send. The stream ends when
 * that token expires; it is opened again at once with a fresh one, and after a failure with
 * growing waits.
 */
export function useIncidentStream(orgId: string, handlers: Handlers): StreamStatus {
  const { withAccessToken } = useAuth();
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const latest = useRef(handlers);
  useEffect(() => {
    latest.current = handlers;
  });

  useEffect(() => {
    const controller = new AbortController();
    let stopped = false;
    let failures = 0;
    let connections = 0;

    async function readOnce(): Promise<void> {
      const res = await withAccessToken(async (token) => {
        const answer = await fetch(`/api/v1/organizations/${encodeURIComponent(orgId)}/stream`, {
          headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
          cache: 'no-store',
          signal: controller.signal,
        });
        // A 401 makes withAccessToken refresh the token and try again.
        if (answer.status === 401) throw new ApiError(401, ErrorCode.Unauthorized, 'Signed out');
        if (!answer.ok || !answer.body) throw new Error(`Stream answered ${answer.status}`);
        return answer;
      });
      setStatus('live');
      failures = 0;
      connections += 1;
      if (connections > 1) latest.current.onResync?.();

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        const { events, rest } = parseServerSentEvents(buffer);
        buffer = rest;
        for (const event of events) {
          if (event.event !== 'incident') continue;
          const parsed = streamIncidentEventSchema.safeParse(JSON.parse(event.data));
          if (parsed.success) latest.current.onIncident(parsed.data);
        }
      }
    }

    async function run(): Promise<void> {
      while (!stopped) {
        try {
          await readOnce();
        } catch {
          if (stopped) return;
          failures += 1;
          setStatus('offline');
        }
        if (stopped) return;
        const wait = failures === 0 ? 0 : Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** failures);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }

    void run();
    return () => {
      stopped = true;
      controller.abort();
    };
  }, [orgId, withAccessToken]);

  return status;
}
