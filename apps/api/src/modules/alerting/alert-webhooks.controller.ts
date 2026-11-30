import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UnauthorizedException,
  Inject,
} from '@nestjs/common';
import { ErrorCode } from '@forgeflow/contracts';
import { z } from 'zod';
import { RATE_LIMITS } from '../../common/constants/rate-limit.constants.js';
import { Public } from '../../common/decorators/public.decorator.js';
import { RateLimit } from '../../common/decorators/rate-limit.decorator.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import type {
  AlertIntakeOutcome,
  AlertIntegrationKind,
} from '../../common/types/alerting.types.js';
import { AlertIntakeService } from './alert-intake.service.js';

const BEARER = /^Bearer\s+(\S{1,512})$/i;

/** What an alert source gets back: the delivery's id, and whether it was seen before. */
interface AlertReceipt {
  id: string;
  duplicate: boolean;
}

function receiptOrThrow(outcome: AlertIntakeOutcome, kind: AlertIntegrationKind): AlertReceipt {
  switch (outcome.status) {
    case 'recorded':
      return { id: outcome.id, duplicate: outcome.duplicate };
    case 'unauthorized':
      throw new UnauthorizedException({
        code: ErrorCode.Unauthorized,
        message: 'Unknown alert integration, or a wrong token.',
      });
    case 'wrong_endpoint':
      throw new BadRequestException({
        code: ErrorCode.BadRequest,
        message:
          kind === 'alertmanager'
            ? 'This integration takes the plain alert format: post to /api/v1/webhooks/alerts/<id>.'
            : 'This integration takes the Alertmanager format: post to /api/v1/webhooks/alertmanager/<id>.',
      });
    case 'invalid':
      throw new BadRequestException({
        code: ErrorCode.ValidationFailed,
        message: 'The alert payload is not valid.',
        details: outcome.issues,
      });
  }
}

/**
 * Alert webhooks, authenticated by the integration's token (Authorization: Bearer <token>).
 * Public: the token is the authentication. Answered at once with 202; the worker maps the
 * alerts and opens or updates incidents.
 */
@Public()
@Controller('webhooks')
export class AlertWebhooksController {
  constructor(@Inject(AlertIntakeService) private readonly intake: AlertIntakeService) {}

  /** Alertmanager's webhook_config (payload version 4). */
  @Post('alertmanager/:integrationId')
  @RateLimit(RATE_LIMITS.webhookPerIp)
  @HttpCode(HttpStatus.ACCEPTED)
  async alertmanager(
    @Param('integrationId', new ZodValidationPipe(z.uuid())) integrationId: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ): Promise<AlertReceipt> {
    const outcome = await this.intake.receive(
      'alertmanager',
      integrationId,
      tokenOf(authorization),
      body,
    );
    return receiptOrThrow(outcome, 'alertmanager');
  }

  /** The plain format, for any other source (a script, another alerting tool). */
  @Post('alerts/:integrationId')
  @RateLimit(RATE_LIMITS.webhookPerIp)
  @HttpCode(HttpStatus.ACCEPTED)
  async generic(
    @Param('integrationId', new ZodValidationPipe(z.uuid())) integrationId: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ): Promise<AlertReceipt> {
    const outcome = await this.intake.receive(
      'webhook',
      integrationId,
      tokenOf(authorization),
      body,
    );
    return receiptOrThrow(outcome, 'webhook');
  }
}

function tokenOf(authorization: string | undefined): string | undefined {
  return authorization ? BEARER.exec(authorization.trim())?.[1] : undefined;
}
