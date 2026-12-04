import { Module, type DynamicModule, type Type } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { currentWorkflowScope } from '@forgeflow/workflow-engine';
import { LoggerModule } from 'nestjs-pino';
import { QUIET_PATHS, REDACTED_LOG_PATHS } from './common/constants/http.constants.js';
import { redactRequestLog } from './common/utils/log-redaction.util.js';
import { API_ENV, CLOCK, TELEMETRY_ADDRESS_POLICY } from './common/constants/injection-tokens.js';
import { HttpExceptionFilter } from './common/filters/http-exception.filter.js';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard.js';
import { OrgPermissionGuard } from './common/guards/org-permission.guard.js';
import { OriginGuard } from './common/guards/origin.guard.js';
import { RateLimitGuard } from './common/guards/rate-limit.guard.js';
import { EnvelopeInterceptor } from './common/interceptors/envelope.interceptor.js';
import {
  anyAddress,
  isPublicAddress,
  type AddressPolicy,
} from './common/utils/address-policy.util.js';
import { systemClock } from './common/utils/clock.util.js';
import { resolveRequestId } from './common/utils/request-id.util.js';
import type { ApiEnv } from './config/env.js';
import { DatabaseModule } from './database/database.module.js';
import { AlertingModule } from './modules/alerting/alerting.module.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { DeploymentsModule } from './modules/deployments/deployments.module.js';
import { GithubModule } from './modules/github/github.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { IncidentsModule } from './modules/incidents/incidents.module.js';
import { IntegrationsModule } from './modules/integrations/integrations.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { OpsModule } from './modules/ops/ops.module.js';
import { OutboxModule } from './modules/outbox/outbox.module.js';
import { OrganizationsModule } from './modules/organizations/organizations.module.js';
import { ProjectsModule } from './modules/projects/projects.module.js';
import { RateLimitModule } from './modules/rate-limit/rate-limit.module.js';
import { RemediationModule } from './modules/remediation/remediation.module.js';
import { StreamModule } from './modules/stream/stream.module.js';
import { TelemetryModule } from './modules/telemetry/telemetry.module.js';
import { WorkflowsModule } from './modules/workflows/workflows.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { WebhooksModule } from './modules/webhooks/webhooks.module.js';

/**
 * What the api and the worker share: settings, clock, logger, database, error emails, and which
 * addresses ForgeFlow connects to for users (datasources, action webhooks, health checks): public
 * ones, any with ALLOW_PRIVATE_ADDRESSES (never in production); tests pass `addressPolicy`.
 */
export function coreImports(
  env: ApiEnv,
  addressPolicy: AddressPolicy = env.ALLOW_PRIVATE_ADDRESSES ? anyAddress : isPublicAddress,
): Array<Type | DynamicModule> {
  return [
    {
      module: class CoreModule {},
      global: true,
      providers: [
        { provide: API_ENV, useValue: env },
        { provide: CLOCK, useValue: systemClock },
        { provide: TELEMETRY_ADDRESS_POLICY, useValue: addressPolicy },
      ],
      exports: [API_ENV, CLOCK, TELEMETRY_ADDRESS_POLICY],
    },
    LoggerModule.forRoot({
      pinoHttp: {
        level: env.LOG_LEVEL,
        genReqId: resolveRequestId,
        autoLogging: { ignore: (req) => QUIET_PATHS.has(req.url ?? '') },
        redact: { paths: REDACTED_LOG_PATHS, censor: '[REDACTED]' },
        // OAuth codes and states in callback URLs: one-time, but no business in a log.
        serializers: { req: redactRequestLog },
        // Lines written while a workflow runs name the run and the step, tracing on or off.
        mixin: () => {
          const scope = currentWorkflowScope();
          return scope ? { run_id: scope.runId, step_key: scope.stepKey } : {};
        },
        ...(env.NODE_ENV === 'development'
          ? { transport: { target: 'pino-pretty', options: { singleLine: true } } }
          : {}),
      },
    }),
    DatabaseModule,
    OpsModule,
  ];
}

@Module({})
export class AppModule {
  static forRoot(
    env: ApiEnv,
    extraImports: Array<Type | DynamicModule> = [],
    addressPolicy?: AddressPolicy,
  ): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ...coreImports(env, addressPolicy),
        RateLimitModule,
        UsersModule,
        AuthModule,
        OrganizationsModule,
        ProjectsModule,
        AuditModule,
        IntegrationsModule,
        OutboxModule,
        WebhooksModule,
        DeploymentsModule,
        GithubModule,
        IncidentsModule,
        NotificationsModule,
        AlertingModule,
        TelemetryModule,
        WorkflowsModule,
        RemediationModule,
        StreamModule,
        HealthModule,
        ...extraImports,
      ],
      providers: [
        { provide: APP_FILTER, useClass: HttpExceptionFilter },
        // Guards run in this order: who is calling, whether a state change is allowed from
        // where it came, then whether the caller is within the route's rate limits.
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: OriginGuard },
        { provide: APP_GUARD, useClass: RateLimitGuard },
        // Last: the caller's role in the organization of the route (@RequirePermission).
        { provide: APP_GUARD, useClass: OrgPermissionGuard },
        { provide: APP_INTERCEPTOR, useClass: EnvelopeInterceptor },
      ],
    };
  }
}
