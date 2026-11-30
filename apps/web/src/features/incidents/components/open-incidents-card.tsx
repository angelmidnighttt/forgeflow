'use client';

import type { Incident } from '@forgeflow/contracts';
import { Siren } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';
import { useAuth } from '@/features/auth/auth-provider';
import { FormError } from '@/features/auth/components/form-alert';
import { errorMessage } from '@/features/auth/messages';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import { incidentsApi } from '../incidents-api';
import { useIncidentStream } from '../use-incident-stream';
import { IncidentTable } from './incidents-view';

const SHOWN = 5;

/** The overview's incidents not resolved yet, the most recent first, kept up to date live. */
export function OpenIncidentsCard() {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [incidents, setIncidents] = useState<Incident[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const page = await withAccessToken((t) =>
        incidentsApi.list(t, organization.id, { active: 'true' }),
      );
      setIncidents(page.incidents.slice(0, SHOWN));
      setMore(page.incidents.length > SHOWN || page.nextCursor !== null);
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    }
  }, [withAccessToken, organization.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const reloadSoon = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void load(), 300);
  }, [load]);
  useEffect(() => () => clearTimeout(timer.current), []);
  useIncidentStream(organization.id, { onIncident: reloadSoon, onResync: reloadSoon });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Incident đang mở</CardTitle>
        <CardDescription>Sự cố chưa được xử lý xong của các project.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FormError message={error} />
        {incidents === null && !error ? <Spinner className="size-5" /> : null}
        {incidents?.length === 0 ? (
          <p className="text-sm text-muted-foreground">Không có incident nào đang mở.</p>
        ) : null}
        {incidents && incidents.length > 0 ? <IncidentTable incidents={incidents} /> : null}
        <Button variant="outline" className="self-start" asChild>
          <Link href={`/orgs/${organization.id}/incidents`}>
            <Siren />
            {more ? 'Xem tất cả incident' : 'Mở trang Incident'}
          </Link>
        </Button>
      </CardContent>
    </Card>
  );
}
