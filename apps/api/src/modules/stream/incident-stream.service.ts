import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { streamIncidentEventSchema, type StreamIncidentEvent } from '@forgeflow/contracts';
import type { DatabaseHandle } from '@forgeflow/database';
import type pg from 'pg';
import { z } from 'zod';
import { DATABASE } from '../../common/constants/injection-tokens.js';
import { STREAM_RELISTEN_MS } from '../../common/constants/stream.constants.js';
import { INCIDENT_CHANNEL } from '../../common/utils/incident-stream.util.js';

type Listener = (event: StreamIncidentEvent) => void;

const notificationSchema = streamIncidentEventSchema.extend({ organizationId: z.uuid() });

/**
 * Fans incident changes out to the api's live streams. One database connection per api process
 * LISTENs on forgeflow_incidents (opened with the first stream); each NOTIFY goes to the streams
 * of its organization only. The worker's changes arrive the same way, since NOTIFY crosses
 * processes.
 */
@Injectable()
export class IncidentStreamService implements OnApplicationShutdown {
  private readonly logger = new Logger(IncidentStreamService.name);
  private readonly listeners = new Map<string, Set<Listener>>();
  private connection: Promise<pg.PoolClient> | undefined;
  private relisten: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(@Inject(DATABASE) private readonly database: DatabaseHandle) {}

  /** Calls `listener` for each change in the organization until the returned function is called. */
  async subscribe(organizationId: string, listener: Listener): Promise<() => void> {
    await this.listening();
    let set = this.listeners.get(organizationId);
    if (!set) {
      set = new Set();
      this.listeners.set(organizationId, set);
    }
    set.add(listener);
    const own = set;
    return () => {
      own.delete(listener);
      if (own.size === 0 && this.listeners.get(organizationId) === own) {
        this.listeners.delete(organizationId);
      }
    };
  }

  /** Streams open now (tests, logs). */
  get size(): number {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }

  async onApplicationShutdown(): Promise<void> {
    this.closed = true;
    clearTimeout(this.relisten);
    const connection = this.connection;
    this.connection = undefined;
    if (connection) (await connection.catch(() => undefined))?.release();
  }

  private listening(): Promise<pg.PoolClient> {
    this.connection ??= this.connect().catch((error: unknown) => {
      this.connection = undefined;
      throw error;
    });
    return this.connection;
  }

  private async connect(): Promise<pg.PoolClient> {
    const client = await this.database.pool.connect();
    client.on('notification', (message) => this.dispatch(message.payload));
    client.on('error', (error) => {
      this.logger.warn({ err: error }, 'Incident stream connection failed; listening again soon');
      client.release(error);
      this.connection = undefined;
      if (this.closed) return;
      this.relisten = setTimeout(() => {
        if (this.listeners.size > 0) this.listening().catch(() => undefined);
      }, STREAM_RELISTEN_MS);
    });
    try {
      await client.query(`LISTEN ${INCIDENT_CHANNEL}`);
    } catch (error) {
      client.release(error instanceof Error ? error : true);
      throw error;
    }
    return client;
  }

  private dispatch(payload: string | undefined): void {
    let parsed: z.infer<typeof notificationSchema>;
    try {
      parsed = notificationSchema.parse(JSON.parse(payload ?? ''));
    } catch {
      this.logger.warn('Ignored a malformed incident notification');
      return;
    }
    const { organizationId, ...event } = parsed;
    for (const listener of this.listeners.get(organizationId) ?? []) listener(event);
  }
}
