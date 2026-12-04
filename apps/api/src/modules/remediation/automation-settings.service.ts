import { Inject, Injectable } from '@nestjs/common';
import type {
  AutomationSettings,
  PolicyProblem,
  SetKillSwitchRequest,
  UpdateAutomationSettingsRequest,
} from '@forgeflow/contracts';
import {
  automationSettings,
  platformFlags,
  users,
  type DatabaseHandle,
  type DbExecutor,
} from '@forgeflow/database';
import { eq } from 'drizzle-orm';
import { DATABASE } from '../../common/constants/injection-tokens.js';
import {
  DEFAULT_AUTOMATION_SETTINGS,
  GLOBAL_KILL_SWITCH_FLAG,
} from '../../common/constants/remediation.constants.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { GlobalKillSwitch, PolicySettings } from '../../common/types/remediation.types.js';
import { AuditService } from '../audit/audit.service.js';

/**
 * An organization's remediation policy (how many approvals, from whom, for how long) and its
 * kill switch, plus the operators' kill switch of the whole installation (platform_flags, read
 * only here: `npm run kill-switch`). Either switch on: no remediation executes.
 */
@Injectable()
export class AutomationSettingsService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /** The organization's policy as stored, the defaults where it never changed it. */
  async policySettings(tx: DbExecutor, organizationId: string): Promise<PolicySettings> {
    const [row] = await tx
      .select()
      .from(automationSettings)
      .where(eq(automationSettings.organizationId, organizationId));
    return {
      approvals: row?.approvals ?? DEFAULT_AUTOMATION_SETTINGS.approvals,
      protectedApprovals: row?.protectedApprovals ?? DEFAULT_AUTOMATION_SETTINGS.protectedApprovals,
      approvalTtlMinutes: row?.approvalTtlMinutes ?? DEFAULT_AUTOMATION_SETTINGS.approvalTtlMinutes,
      allowSelfApproval: row?.allowSelfApproval ?? DEFAULT_AUTOMATION_SETTINGS.allowSelfApproval,
      killSwitch: row?.killSwitch ?? false,
      killSwitchReason: row?.killSwitchReason ?? null,
    };
  }

  /** The operators' switch for every organization. */
  async globalKillSwitch(tx: DbExecutor): Promise<GlobalKillSwitch> {
    const [row] = await tx
      .select()
      .from(platformFlags)
      .where(eq(platformFlags.name, GLOBAL_KILL_SWITCH_FLAG));
    return {
      on: row?.enabled ?? false,
      reason: row?.reason ?? null,
      changedAt: row?.changedAt ?? null,
    };
  }

  /** Which kill switch stops remediations of the organization now, if one does. */
  async killSwitchProblem(tx: DbExecutor, organizationId: string): Promise<PolicyProblem | null> {
    const global = await this.globalKillSwitch(tx);
    if (global.on) {
      return {
        code: 'global_kill_switch',
        message: `ForgeFlow's operators turned automation off for everyone${global.reason ? `: ${global.reason}` : '.'}`,
      };
    }
    const settings = await this.policySettings(tx, organizationId);
    if (settings.killSwitch) {
      return {
        code: 'kill_switch',
        message: `The organization's kill switch is on${settings.killSwitchReason ? `: ${settings.killSwitchReason}` : ''}. No remediation runs until an owner or admin turns it off.`,
      };
    }
    return null;
  }

  async get(organizationId: string): Promise<AutomationSettings> {
    return this.database.withTenant({ organizationId }, (tx) => this.view(tx, organizationId));
  }

  async update(
    actor: AuditActor,
    organizationId: string,
    body: UpdateAutomationSettingsRequest,
  ): Promise<AutomationSettings> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const before = await this.policySettings(tx, organizationId);
      const changes = Object.fromEntries(
        Object.entries(body).filter(
          ([key, value]) => value !== undefined && before[key as keyof PolicySettings] !== value,
        ),
      ) as UpdateAutomationSettingsRequest;
      if (Object.keys(changes).length > 0) {
        await tx
          .insert(automationSettings)
          .values({ organizationId, ...changes })
          .onConflictDoUpdate({ target: automationSettings.organizationId, set: changes });
        await this.audit.record(tx, {
          organizationId,
          actor,
          action: 'automation.settings_updated',
          target: { type: 'automation_settings', id: organizationId },
          metadata: {
            changes: Object.fromEntries(
              Object.entries(changes).map(([key, to]) => [
                key,
                { from: before[key as keyof PolicySettings], to },
              ]),
            ),
          },
        });
      }
      return this.view(tx, organizationId);
    });
  }

  /** Turns the organization's kill switch on (with why) or off. Setting it as it is changes nothing. */
  async setKillSwitch(
    actor: AuditActor,
    organizationId: string,
    body: SetKillSwitchRequest,
  ): Promise<AutomationSettings> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const before = await this.policySettings(tx, organizationId);
      if (before.killSwitch !== body.on) {
        const values = {
          killSwitch: body.on,
          killSwitchReason: body.on ? body.reason || null : null,
          killSwitchChangedBy: actor.userId,
          killSwitchChangedAt: new Date(),
        };
        await tx
          .insert(automationSettings)
          .values({ organizationId, ...values })
          .onConflictDoUpdate({ target: automationSettings.organizationId, set: values });
        await this.audit.record(tx, {
          organizationId,
          actor,
          action: body.on ? 'automation.kill_switch_on' : 'automation.kill_switch_off',
          target: { type: 'automation_settings', id: organizationId },
          metadata: body.on ? { reason: values.killSwitchReason } : {},
        });
      }
      return this.view(tx, organizationId);
    });
  }

  private async view(tx: DbExecutor, organizationId: string): Promise<AutomationSettings> {
    const [row] = await tx
      .select({ settings: automationSettings, name: users.name, email: users.email })
      .from(automationSettings)
      .leftJoin(users, eq(users.id, automationSettings.killSwitchChangedBy))
      .where(eq(automationSettings.organizationId, organizationId));
    const settings = await this.policySettings(tx, organizationId);
    const global = await this.globalKillSwitch(tx);
    const changedBy = row?.settings.killSwitchChangedBy;
    return {
      killSwitch: {
        on: settings.killSwitch,
        reason: settings.killSwitchReason,
        changedBy:
          changedBy && row?.email
            ? { id: changedBy, name: row.name ?? null, email: row.email }
            : null,
        changedAt: row?.settings.killSwitchChangedAt?.toISOString() ?? null,
      },
      globalKillSwitch: {
        on: global.on,
        reason: global.reason,
        changedAt: global.changedAt?.toISOString() ?? null,
      },
      approvals: settings.approvals,
      protectedApprovals: settings.protectedApprovals,
      approvalTtlMinutes: settings.approvalTtlMinutes,
      allowSelfApproval: settings.allowSelfApproval,
    };
  }
}
