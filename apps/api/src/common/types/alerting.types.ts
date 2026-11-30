import type {
  AlertRule,
  AlertStatus,
  Incident,
  NotificationRule,
  Severity,
} from '@forgeflow/contracts';

/** An alert from any source, in one shape: what the processing works on. */
export interface NormalizedAlert {
  fingerprint: string;
  name: string;
  status: AlertStatus;
  severity: Severity;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  sourceUrl: string | null;
  /**
   * When the firing began. The plain webhook may leave it out: then it is null and the alert
   * continues the firing already recorded for its fingerprint (or starts one now).
   */
  startsAt: Date | null;
  endsAt: Date | null;
}

export type AlertIntegrationKind = 'alertmanager' | 'webhook';

/** The outbox payload of `alerts.received` (written by forgeflow_record_alert_delivery). */
export interface AlertsReceivedPayload {
  deliveryId: string;
  integrationId: string;
  kind: AlertIntegrationKind;
  body: unknown;
}

/** The incident an alert went to, and whether it was opened by this alert. */
export interface IncidentAttachment {
  incidentId: string;
  opened: boolean;
}

/** An alert as the timeline names it. */
export interface AlertMention {
  id: string;
  name: string;
}

/** Why a delivery to the alert webhook was refused, or what became of it. */
export type AlertIntakeOutcome =
  | { status: 'recorded'; id: string; duplicate: boolean }
  /** Unknown or disabled integration, or a wrong token: the caller cannot tell which. */
  | { status: 'unauthorized' }
  /** The integration takes the other payload format (its webhook URL is the other one). */
  | { status: 'wrong_endpoint' }
  | { status: 'invalid'; issues: unknown };

export type UpdateIncidentOutcome =
  | { status: 'updated'; incident: Incident }
  | {
      status:
        'not_found' | 'version_conflict' | 'invalid_transition' | 'alerts_firing' | 'not_member';
    };

export type CreateIncidentOutcome =
  | { status: 'created'; incident: Incident }
  | { status: 'project_not_found' | 'environment_not_found' };

/** Shared by alert rules and notification rules. */
export type RuleProblem = 'not_found' | 'project_not_found' | 'environment_not_found';

export type AlertRuleOutcome = { status: 'saved'; rule: AlertRule } | { status: RuleProblem };

export type NotificationRuleOutcome =
  { status: 'saved'; rule: NotificationRule } | { status: RuleProblem | 'not_member' };
