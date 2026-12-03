import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Evidence, Investigation, TemplateKind } from '@forgeflow/contracts';
import {
  aiEvidence,
  alerts,
  deployments,
  environments,
  incidentAlerts,
  incidents,
  integrations,
  investigations,
  projects,
  users,
  wfRuns,
  type DatabaseHandle,
  type DbExecutor,
  type EvidenceRow,
  type IncidentRow,
  type InvestigationRow,
  type InvestigationTrigger,
} from '@forgeflow/database';
import { startWorkflow } from '@forgeflow/workflow-engine';
import { and, asc, desc, eq, gte, inArray, lte } from 'drizzle-orm';
import { CLOCK, DATABASE } from '../../common/constants/injection-tokens.js';
import {
  WINDOW_AFTER_MINUTES,
  WINDOW_BEFORE_MINUTES,
} from '../../common/constants/telemetry.constants.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { Clock } from '../../common/types/clock.types.js';
import type { ClaimedOutboxEvent } from '../../common/types/outbox.types.js';
import type {
  InvestigationPlan,
  NewEvidence,
  PlannedTemplate,
  QueryWindow,
  TemplateContext,
} from '../../common/types/telemetry.types.js';
import { announceIncident } from '../../common/utils/incident-stream.util.js';
import { PermanentOutboxError } from '../../common/utils/outbox.util.js';
import { fillTemplate } from '../../common/utils/query-template.util.js';
import { investigationWorkflow } from '../../common/workflows/investigation.workflow.js';
import { AuditService } from '../audit/audit.service.js';
import { DatasourceClientService } from './datasource-client.service.js';
import { DatasourcesService } from './datasources.service.js';
import { rowsOf } from './query-templates.service.js';

/** Deployments this long before the incident started count as evidence too. */
const DEPLOYMENTS_BEFORE_MINUTES = 60;
const MAX_DEPLOYMENTS = 10;

/** A query that failed for a reason another attempt may not meet (the workflow retries it). */
export class RetryableQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableQueryError';
  }
}

export type RequestInvestigationOutcome =
  | { status: 'requested'; investigation: Investigation }
  | { status: 'incident_not_found' }
  | { status: 'in_progress' };

/** The workflow run of an investigation. */
export function investigationRunId(investigationId: string): string {
  return `investigation:${investigationId}`;
}

function windowOf(plan: InvestigationPlan): QueryWindow {
  return { start: new Date(plan.window.start), end: new Date(plan.window.end) };
}

/** The window around an incident: from before it started until now, at most a while after. */
export function investigationWindow(startedAt: Date, now: Date): QueryWindow {
  const start = new Date(startedAt.getTime() - WINDOW_BEFORE_MINUTES * 60_000);
  const latest = new Date(startedAt.getTime() + WINDOW_AFTER_MINUTES * 60_000);
  const end = new Date(Math.min(now.getTime(), latest.getTime()));
  // An alert may claim to start in the future (clock skew): keep the window a real span.
  return { start, end: end > start ? end : new Date(start.getTime() + 60_000) };
}

/**
 * Investigations: when an incident opens (and again on request), the incident-investigation
 * workflow (InvestigationWorkflowService) runs the project's query templates against the
 * organization's datasources over a window around the incident, and stores bounded results as
 * evidence, with the deployments of that time. This service holds what its steps do. Gathering
 * never touches the incident itself: a datasource that is down only gives evidence "error".
 */
@Injectable()
export class InvestigationsService {
  private readonly logger = new Logger(InvestigationsService.name);

  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(DatasourcesService) private readonly datasources: DatasourcesService,
    @Inject(DatasourceClientService) private readonly client: DatasourceClientService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Starts an investigation of `incident` within `tx` (the transaction that opened it, or the
   * request's; its tenant context is the incident's organization): the row, and the workflow run
   * that gathers it, exist exactly when that transaction commits. `delaySeconds` gives the
   * backends time to receive the telemetry of the moment.
   */
  async schedule(
    tx: DbExecutor,
    incident: IncidentRow,
    trigger: InvestigationTrigger,
    requestedBy: string | null,
    delaySeconds = 0,
  ): Promise<InvestigationRow> {
    const now = this.clock();
    const window = investigationWindow(incident.startedAt, now);
    const [row] = await tx
      .insert(investigations)
      .values({
        organizationId: incident.organizationId,
        incidentId: incident.id,
        status: 'pending',
        trigger,
        windowStart: window.start,
        windowEnd: window.end,
        requestedBy,
      })
      .returning();
    if (!row) throw new Error('Investigation insert returned no row');
    await startWorkflow(
      tx,
      investigationWorkflow,
      { investigationId: row.id },
      { id: investigationRunId(row.id), delay: delaySeconds * 1000 },
    );
    return row;
  }

  /** Gathers the evidence again, on a person's request; refused while a gathering is under way. */
  async request(
    actor: AuditActor,
    organizationId: string,
    incidentId: string,
  ): Promise<RequestInvestigationOutcome> {
    return this.database.withTenant(
      { organizationId, userId: actor.userId },
      async (tx): Promise<RequestInvestigationOutcome> => {
        // Locks the incident: two requests at once cannot both pass the check below.
        const [incident] = await tx
          .select()
          .from(incidents)
          .where(and(eq(incidents.organizationId, organizationId), eq(incidents.id, incidentId)))
          .for('update');
        if (!incident) return { status: 'incident_not_found' };
        const [busy] = await tx
          .select({ id: investigations.id })
          .from(investigations)
          .where(
            and(
              eq(investigations.incidentId, incident.id),
              inArray(investigations.status, ['pending', 'running']),
            ),
          )
          .limit(1);
        if (busy) {
          // Its workflow may have stopped without telling it (failed outside a step, cancelled
          // by hand, deleted): then it is over, not in progress.
          const [run] = await tx
            .select({ status: wfRuns.status })
            .from(wfRuns)
            .where(eq(wfRuns.id, investigationRunId(busy.id)));
          if (run && !['completed', 'failed', 'cancelled'].includes(run.status)) {
            return { status: 'in_progress' };
          }
          await tx
            .update(investigations)
            .set({ status: 'failed', error: 'The gathering stopped.', finishedAt: this.clock() })
            .where(eq(investigations.id, busy.id));
        }

        const row = await this.schedule(tx, incident, 'manual', actor.userId);
        await this.audit.record(tx, {
          organizationId,
          actor,
          action: 'investigation.requested',
          target: { type: 'investigation', id: row.id },
          metadata: { incidentId: incident.id, title: incident.title },
        });
        await announceIncident(tx, organizationId, incident.id, 'updated');
        const [investigation] = await this.views(tx, [row]);
        return { status: 'requested', investigation: investigation! };
      },
    );
  }

  /** The incident's latest investigation with its evidence; null when it has none. */
  async latest(
    organizationId: string,
    incidentId: string,
  ): Promise<Investigation | null | 'incident_not_found'> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const [incident] = await tx
        .select({ id: incidents.id })
        .from(incidents)
        .where(and(eq(incidents.organizationId, organizationId), eq(incidents.id, incidentId)));
      if (!incident) return 'incident_not_found';
      const [row] = await tx
        .select()
        .from(investigations)
        .where(
          and(
            eq(investigations.organizationId, organizationId),
            eq(investigations.incidentId, incidentId),
          ),
        )
        .orderBy(desc(investigations.createdAt), desc(investigations.id))
        .limit(1);
      if (!row) return null;
      const [view] = await this.views(tx, [row]);
      return view!;
    });
  }

  // ------------------------------------------------------------------- the workflow's steps

  /**
   * The outbox handler of `investigation.collect`, kept for events queued by the version before
   * the workflow engine: it starts the workflow of that investigation instead.
   */
  async handle(event: ClaimedOutboxEvent): Promise<void> {
    const investigationId = event.payload.investigationId;
    const organizationId = event.organizationId;
    if (typeof investigationId !== 'string' || !organizationId) {
      throw new PermanentOutboxError('Malformed investigation.collect payload');
    }
    await this.database.withTenant({ organizationId }, (tx) =>
      startWorkflow(
        tx,
        investigationWorkflow,
        { investigationId },
        { id: investigationRunId(investigationId) },
      ),
    );
  }

  /**
   * Step "begin": marks the investigation running (window end moved to now, within the limit)
   * and reads what the queries need, as JSON. Null when it is already finished.
   */
  async begin(organizationId: string, investigationId: string): Promise<InvestigationPlan | null> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const [row] = await tx
        .select()
        .from(investigations)
        .where(
          and(
            eq(investigations.organizationId, organizationId),
            eq(investigations.id, investigationId),
          ),
        )
        .for('update');
      if (!row || row.status === 'done' || row.status === 'failed') return null;
      const [incident] = await tx.select().from(incidents).where(eq(incidents.id, row.incidentId));
      if (!incident) return null;
      const window = investigationWindow(incident.startedAt, this.clock());
      await tx
        .update(investigations)
        .set({ status: 'running', startedAt: this.clock(), windowEnd: window.end })
        .where(eq(investigations.id, row.id));
      const templates = await rowsOf(tx, organizationId, incident.projectId);
      return {
        incidentId: incident.id,
        projectId: incident.projectId,
        environmentId: incident.environmentId,
        startedAt: incident.startedAt.toISOString(),
        window: { start: row.windowStart.toISOString(), end: window.end.toISOString() },
        context: await templateContext(tx, incident),
        templates: templates.map((t) => ({
          id: t.id,
          kind: t.kind as TemplateKind,
          name: t.name,
          query: t.query,
          integrationId: t.integrationId,
        })),
      };
    });
  }

  /** Step "deployments": the project's deployments (of the incident's environment) around it. */
  async deploymentEvidence(organizationId: string, plan: InvestigationPlan): Promise<NewEvidence> {
    const startedAt = new Date(plan.startedAt);
    const window = windowOf(plan);
    const since = new Date(startedAt.getTime() - DEPLOYMENTS_BEFORE_MINUTES * 60_000);
    const from = since < window.start ? since : window.start;
    const rows = await this.database.withTenant({ organizationId }, (tx) =>
      tx
        .select()
        .from(deployments)
        .where(
          and(
            eq(deployments.organizationId, organizationId),
            eq(deployments.projectId, plan.projectId),
            eq(deployments.kind, 'deployment'),
            plan.environmentId ? eq(deployments.environmentId, plan.environmentId) : undefined,
            gte(deployments.createdAt, from),
            lte(deployments.createdAt, window.end),
          ),
        )
        .orderBy(desc(deployments.createdAt))
        .limit(MAX_DEPLOYMENTS),
    );
    const base = {
      kind: 'deployment' as const,
      title: 'Deployments',
      query: null,
      templateId: null,
      integrationId: null,
    };
    const data = {
      deployments: rows.map((d) => ({
        id: d.id,
        version: d.version,
        sha: d.sha,
        environment: d.environmentName,
        status: d.status,
        at: d.createdAt.toISOString(),
        url: d.url,
      })),
    };
    if (rows.length === 0) {
      return {
        ...base,
        status: 'empty',
        data,
        note: `No deployment in the ${DEPLOYMENTS_BEFORE_MINUTES} minutes before the incident or since.`,
      };
    }
    return {
      ...base,
      status: rows.length >= MAX_DEPLOYMENTS ? 'truncated' : 'ok',
      data,
      note: rows.length >= MAX_DEPLOYMENTS ? `The latest ${MAX_DEPLOYMENTS} deployments.` : null,
    };
  }

  /**
   * Step "query:<template id>": one template's query. A failure another attempt may not meet (no
   * answer, a timeout, a 5xx) throws RetryableQueryError while attempts remain; anything else,
   * and the last attempt, is evidence with status "error".
   */
  async runTemplate(
    organizationId: string,
    plan: InvestigationPlan,
    template: PlannedTemplate,
    attempt: { number: number; max: number },
  ): Promise<NewEvidence> {
    const base = {
      kind: template.kind,
      title: template.name,
      templateId: template.id,
      integrationId: template.integrationId,
    };
    const filled = fillTemplate(template.query, plan.context);
    if (!filled.ok) {
      return {
        ...base,
        query: template.query,
        status: 'error',
        data: null,
        note: `Not run: this incident has no value for ${filled.missing.map((m) => `{{${m}}}`).join(', ')}.`,
      };
    }
    const datasource = await this.datasources.connection(organizationId, template.integrationId);
    if (!datasource || datasource.status !== 'active') {
      return {
        ...base,
        query: filled.query,
        status: 'error',
        data: null,
        note: datasource ? 'Not run: the datasource is disabled.' : 'The datasource is gone.',
      };
    }
    const { retryable, ...result } = await this.client.run(
      datasource,
      template.kind,
      filled.query,
      windowOf(plan),
    );
    if (retryable && attempt.number < attempt.max) {
      throw new RetryableQueryError(result.note ?? 'The query failed');
    }
    return { ...base, query: filled.query, ...result };
  }

  /** Step "store": the evidence, in order, and the investigation done. */
  async store(
    organizationId: string,
    investigationId: string,
    incidentId: string,
    evidence: NewEvidence[],
  ): Promise<void> {
    await this.database.withTenant({ organizationId }, async (tx) => {
      const [current] = await tx
        .select({ status: investigations.status })
        .from(investigations)
        .where(eq(investigations.id, investigationId))
        .for('update');
      if (current?.status !== 'running') return;
      await tx.insert(aiEvidence).values(
        evidence.map((item, position) => ({
          organizationId,
          investigationId,
          kind: item.kind,
          status: item.status,
          title: item.title,
          query: item.query,
          templateId: item.templateId,
          integrationId: item.integrationId,
          data: item.data ?? {},
          note: item.note,
          position,
        })),
      );
      await tx
        .update(investigations)
        .set({ status: 'done', finishedAt: this.clock() })
        .where(eq(investigations.id, investigationId));
      await announceIncident(tx, organizationId, incidentId, 'updated');
    });
    const failed = evidence.filter((item) => item.status === 'error').length;
    if (failed > 0) {
      this.logger.warn(
        { investigationId, failed, total: evidence.length },
        'Some queries of an investigation failed',
      );
    }
  }

  /** Step "fail": the investigation failed (or was cancelled) as a whole. */
  async fail(organizationId: string, investigationId: string, message: string): Promise<void> {
    await this.database.withTenant({ organizationId }, async (tx) => {
      const [row] = await tx
        .update(investigations)
        .set({ status: 'failed', error: message, finishedAt: this.clock() })
        .where(
          and(
            eq(investigations.id, investigationId),
            inArray(investigations.status, ['pending', 'running']),
          ),
        )
        .returning({ incidentId: investigations.incidentId });
      if (row) await announceIncident(tx, organizationId, row.incidentId, 'updated');
    });
  }

  private async views(tx: DbExecutor, rows: InvestigationRow[]): Promise<Investigation[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const evidence = await tx
      .select()
      .from(aiEvidence)
      .where(inArray(aiEvidence.investigationId, ids))
      .orderBy(asc(aiEvidence.position));
    const sourceIds = [
      ...new Set(evidence.map((e) => e.integrationId).filter((id): id is string => id !== null)),
    ];
    const sources =
      sourceIds.length === 0
        ? []
        : await tx
            .select({ id: integrations.id, name: integrations.name })
            .from(integrations)
            .where(inArray(integrations.id, sourceIds));
    const sourceName = new Map(sources.map((s) => [s.id, s.name]));
    const peopleIds = [
      ...new Set(rows.map((r) => r.requestedBy).filter((id): id is string => id !== null)),
    ];
    const people =
      peopleIds.length === 0
        ? []
        : await tx
            .select({ id: users.id, name: users.name, email: users.email })
            .from(users)
            .where(inArray(users.id, peopleIds));
    const personOf = new Map(people.map((p) => [p.id, p]));
    return rows.map((row) => ({
      id: row.id,
      incidentId: row.incidentId,
      status: row.status,
      trigger: row.trigger,
      windowStart: row.windowStart.toISOString(),
      windowEnd: row.windowEnd.toISOString(),
      requestedBy: (row.requestedBy && personOf.get(row.requestedBy)) || null,
      error: row.error,
      startedAt: row.startedAt?.toISOString() ?? null,
      finishedAt: row.finishedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      evidence: evidence
        .filter((e) => e.investigationId === row.id)
        .map((e) => toEvidence(e, sourceName)),
    }));
  }
}

/** The values of a template's placeholders: project, environment, the first alert. */
async function templateContext(tx: DbExecutor, incident: IncidentRow): Promise<TemplateContext> {
  const [project] = await tx
    .select({ name: projects.name })
    .from(projects)
    .where(eq(projects.id, incident.projectId));
  const [environment] = incident.environmentId
    ? await tx
        .select({ name: environments.name })
        .from(environments)
        .where(eq(environments.id, incident.environmentId))
    : [];
  const [alert] = await tx
    .select({ name: alerts.name, labels: alerts.labels })
    .from(incidentAlerts)
    .innerJoin(alerts, eq(alerts.id, incidentAlerts.alertId))
    .where(eq(incidentAlerts.incidentId, incident.id))
    .orderBy(asc(alerts.startsAt), asc(alerts.id))
    .limit(1);
  return {
    project: project?.name ?? '',
    environment: environment?.name ?? null,
    alertname: alert?.name ?? null,
    labels: alert?.labels ?? {},
  };
}

function toEvidence(row: EvidenceRow, sourceName: Map<string, string>): Evidence {
  const name = row.integrationId ? sourceName.get(row.integrationId) : undefined;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    title: row.title,
    query: row.query,
    datasource: row.integrationId && name !== undefined ? { id: row.integrationId, name } : null,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    // Stored as the contract's data of its kind (an error keeps none).
    data: row.status === 'error' ? null : (row.data as never),
  } as Evidence;
}
