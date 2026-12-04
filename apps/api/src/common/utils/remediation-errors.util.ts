import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ErrorCode } from '@forgeflow/contracts';

/**
 * An adapter's failure to carry out an action, in words safe to store and show (never a secret).
 * `retryable`: another attempt (same idempotency key) may succeed (a timeout, a 5xx); otherwise
 * the execution fails at once (refused, misconfigured).
 */
export class ActionError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ActionError';
  }
}

const notFound = (what: string) =>
  new NotFoundException({ code: ErrorCode.NotFound, message: `${what} not found.` });

export const recommendationNotFound = () => notFound('Recommendation');
export const remediationActionNotFound = () => notFound('Remediation action');
export const actionWebhookNotFound = () => notFound('Action webhook');
export const automationRunNotFound = () => notFound('Automation run');

/** 400 like a failed validation, for one field. */
export function invalidField(path: string, message: string): BadRequestException {
  return new BadRequestException({
    code: ErrorCode.ValidationFailed,
    message: 'Request validation failed.',
    details: [{ path, message }],
  });
}

export function remediationInProgress(recommendationId: string | null): ConflictException {
  return new ConflictException({
    code: ErrorCode.RemediationInProgress,
    message:
      'A remediation of this environment is already under way (awaiting approval or running). Wait for it to end, or cancel it.',
    ...(recommendationId ? { details: { recommendationId } } : {}),
  });
}

export function alreadyVoted(): ConflictException {
  return new ConflictException({
    code: ErrorCode.AlreadyVoted,
    message: 'You already voted on this approval.',
  });
}

export function approvalClosed(): ConflictException {
  return new ConflictException({
    code: ErrorCode.ApprovalClosed,
    message: 'This approval is no longer pending: it was already decided or cancelled.',
  });
}

export function approvalExpired(): ConflictException {
  return new ConflictException({
    code: ErrorCode.ApprovalExpired,
    message: 'This approval expired. Propose the remediation again if it is still needed.',
  });
}

export function selfApprovalNotAllowed(): ForbiddenException {
  return new ForbiddenException({
    code: ErrorCode.SelfApprovalNotAllowed,
    message: 'You proposed this remediation: someone else has to approve or reject it.',
  });
}

export function approverRoleRequired(): ForbiddenException {
  return new ForbiddenException({
    code: ErrorCode.ApproverRoleRequired,
    message: 'Only owners and admins approve a remediation of a protected environment.',
  });
}

export function actionDisabled(): ConflictException {
  return new ConflictException({
    code: ErrorCode.ActionDisabled,
    message: 'This action is turned off. Turn it on in the project settings first.',
  });
}

export function killSwitchOn(message: string): ConflictException {
  return new ConflictException({ code: ErrorCode.KillSwitchOn, message });
}

export function incidentResolved(): ConflictException {
  return new ConflictException({
    code: ErrorCode.InvalidTransition,
    message: 'The incident is resolved: there is nothing to remediate.',
  });
}

export function webhookInUse(actions: string[]): ConflictException {
  return new ConflictException({
    code: ErrorCode.InUse,
    message: 'Actions send to this webhook. Point them elsewhere or delete them first.',
    details: { actions },
  });
}

export function cannotCancel(): ForbiddenException {
  return new ForbiddenException({
    code: ErrorCode.Forbidden,
    message: 'Only the person who proposed it, or an owner or admin, can cancel it.',
  });
}

export function notCancellable(): ConflictException {
  return new ConflictException({
    code: ErrorCode.Conflict,
    message: 'It is already running or over: only a remediation that has not run can be cancelled.',
  });
}

export function idempotencyKeyRequired(): BadRequestException {
  return new BadRequestException({
    code: ErrorCode.BadRequest,
    message:
      'Send an Idempotency-Key header (up to 200 of A-Z a-z 0-9 . _ : -), the same on retries.',
  });
}

export function idempotencyKeyReused(): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: ErrorCode.IdempotencyKeyReused,
    message: 'This Idempotency-Key was already used for a different vote.',
  });
}
