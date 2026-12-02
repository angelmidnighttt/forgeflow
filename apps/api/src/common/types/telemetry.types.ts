import type { DatasourceAuth, DatasourceKind } from '@forgeflow/contracts';
import type { EvidenceKind, EvidenceStatus } from '@forgeflow/database';

/** What `integrations.config` holds for a datasource (prometheus, loki, tempo). */
export interface DatasourceConfig {
  url: string;
  auth: DatasourceAuth;
  /** Basic auth's user name. */
  username: string | null;
  /** Tempo: where a trace opens, {traceId} in it. */
  traceUrlTemplate: string | null;
}

/** A datasource as the code that queries it needs it: where, and the credential in clear. */
export interface DatasourceConnection extends DatasourceConfig {
  id: string;
  kind: DatasourceKind;
  name: string;
  status: 'active' | 'disabled';
  /** The password (basic) or token (bearer); undefined when none is stored. */
  secret: string | undefined;
}

/** The time span the queries of an investigation look at. */
export interface QueryWindow {
  start: Date;
  end: Date;
}

/** What one query found, ready to be stored as evidence. */
export interface EvidenceResult {
  status: EvidenceStatus;
  data: Record<string, unknown> | null;
  /** What was cut at a limit, or why it failed. */
  note: string | null;
}

/** One piece of evidence to store, in order. */
export interface NewEvidence extends EvidenceResult {
  kind: EvidenceKind;
  title: string;
  query: string | null;
  templateId: string | null;
  integrationId: string | null;
}

/** The values placeholders of a query template take, from the incident. */
export interface TemplateContext {
  project: string;
  environment: string | null;
  alertname: string | null;
  /** The labels of the incident's first alert. */
  labels: Record<string, string>;
}

/** A template with its placeholders filled in, or the placeholders that had no value. */
export type FilledTemplate = { ok: true; query: string } | { ok: false; missing: string[] };

/** The payload of an `investigation.collect` outbox event. */
export interface InvestigationCollectPayload {
  investigationId: string;
}
