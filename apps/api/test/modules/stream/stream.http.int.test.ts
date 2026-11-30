import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { Incident, Project } from '@forgeflow/contracts';
import { createDatabase, type DatabaseHandle } from '@forgeflow/database';
import { createApp } from '../../../src/app.factory.js';
import { IncidentStreamService } from '../../../src/modules/stream/incident-stream.service.js';
import { bearer, client, envFor, type SignedIn } from '../../support/http.js';
import { addMember, createOrganization, verifiedUser } from '../../support/organizations.js';
import { testOwnerDatabaseUrl } from '../../support/test-database.js';

let database: DatabaseHandle;
let app: INestApplication;
let base: string;

beforeAll(async () => {
  database = createDatabase(testOwnerDatabaseUrl(), { max: 2 });
  app = await createApp(envFor());
  // A real port: supertest would wait for the end of a stream that never ends.
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

afterAll(async () => {
  await app.close();
  await database.close();
});

/** An open stream, read as text as it arrives. */
interface Stream {
  status: number;
  contentType: string | null;
  /** Resolves with everything read so far once it contains `text`. */
  waitFor(text: string, timeoutMs?: number): Promise<string>;
  received(): string;
  close(): void;
}

async function openStream(organizationId: string, user: SignedIn): Promise<Stream> {
  const controller = new AbortController();
  const res = await fetch(`${base}/api/v1/organizations/${organizationId}/stream`, {
    headers: { Authorization: bearer(user) },
    signal: controller.signal,
  });
  let text = '';
  const decoder = new TextDecoder();
  const reading = (async () => {
    if (!res.body) return;
    const reader = res.body.getReader();
    for (;;) {
      const chunk = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (chunk.done) return;
      text += decoder.decode(chunk.value, { stream: true });
    }
  })();
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    async waitFor(wanted, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      while (!text.includes(wanted)) {
        if (Date.now() > deadline) throw new Error(`"${wanted}" not received; got: ${text}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return text;
    },
    received: () => text,
    close() {
      controller.abort();
      void reading;
    },
  };
}

async function organizationWithProject() {
  const owner = await verifiedUser(app, database);
  const organization = await createOrganization(app, owner);
  const project = (
    await client(app)
      .post(`/api/v1/organizations/${organization.id}/projects`)
      .set('Authorization', bearer(owner))
      .send({ name: 'Demo' })
      .expect(201)
  ).body.data as Project;
  const openIncident = async () =>
    (
      await client(app)
        .post(`/api/v1/organizations/${organization.id}/incidents`)
        .set('Authorization', bearer(owner))
        .send({ title: 'Slow', severity: 'medium', projectId: project.id })
        .expect(201)
    ).body.data as Incident;
  return { owner, organizationId: organization.id, project, openIncident };
}

describe('the live stream', () => {
  it('sends the incidents of the organization as they change, to viewers too', async () => {
    const org = await organizationWithProject();
    const viewer = await verifiedUser(app, database);
    await addMember(database, org.organizationId, viewer, 'viewer');
    const stream = await openStream(org.organizationId, viewer);
    try {
      expect(stream.status).toBe(200);
      expect(stream.contentType).toBe('text/event-stream; charset=utf-8');
      await stream.waitFor(': connected');

      const incident = await org.openIncident();
      const created = `event: incident\ndata: ${JSON.stringify({ incidentId: incident.id, change: 'created' })}`;
      await stream.waitFor(created);

      await client(app)
        .post(`/api/v1/organizations/${org.organizationId}/incidents/${incident.id}/notes`)
        .set('Authorization', bearer(org.owner))
        .send({ body: 'Looking' })
        .expect(201);
      await stream.waitFor(JSON.stringify({ incidentId: incident.id, change: 'updated' }));
    } finally {
      stream.close();
    }
  });

  it("never carries another organization's incidents", async () => {
    const a = await organizationWithProject();
    const b = await organizationWithProject();
    const streamA = await openStream(a.organizationId, a.owner);
    const streamB = await openStream(b.organizationId, b.owner);
    try {
      await streamB.waitFor(': connected');
      const incident = await a.openIncident();
      await streamA.waitFor(incident.id);
      // A's event was delivered; B, listening on the same connection, got nothing of it.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(streamB.received()).not.toContain(incident.id);
    } finally {
      streamA.close();
      streamB.close();
    }
  });

  it('is only for members, and lets go of a closed stream', async () => {
    const org = await organizationWithProject();
    const outsider = await verifiedUser(app, database);
    const refused = await openStream(org.organizationId, outsider);
    expect(refused.status).toBe(404);
    refused.close();

    const streams = app.get(IncidentStreamService);
    const before = streams.size;
    const stream = await openStream(org.organizationId, org.owner);
    await stream.waitFor(': connected');
    expect(streams.size).toBe(before + 1);
    stream.close();
    const deadline = Date.now() + 2_000;
    while (streams.size > before && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(streams.size).toBe(before);
  });
});
