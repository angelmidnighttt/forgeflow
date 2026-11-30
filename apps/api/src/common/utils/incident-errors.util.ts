import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ErrorCode } from '@forgeflow/contracts';

export function incidentNotFound(): NotFoundException {
  return new NotFoundException({ code: ErrorCode.NotFound, message: 'Incident not found.' });
}

export function ruleNotFound(): NotFoundException {
  return new NotFoundException({ code: ErrorCode.NotFound, message: 'Rule not found.' });
}

/** 409: someone changed the incident since the caller read it. */
export function versionConflict(): ConflictException {
  return new ConflictException({
    code: ErrorCode.VersionConflict,
    message: 'The incident changed since you loaded it. Reload it and try again.',
  });
}

export function invalidTransition(): ConflictException {
  return new ConflictException({
    code: ErrorCode.InvalidTransition,
    message: 'The incident cannot move to that status from its current one.',
  });
}

export function alertsStillFiring(): ConflictException {
  return new ConflictException({
    code: ErrorCode.AlertsStillFiring,
    message: 'Alerts of this incident are still firing. Resolve it anyway with confirm: true.',
  });
}

/** 400 like a failed validation, for a field naming something the organization does not have. */
function invalidField(path: string, message: string): BadRequestException {
  return new BadRequestException({
    code: ErrorCode.ValidationFailed,
    message: 'Request validation failed.',
    details: [{ path, message }],
  });
}

/** A user id in the body that is not a member of the organization. */
export function notAMember(path: string): BadRequestException {
  return invalidField(path, 'Only members of the organization can be chosen.');
}

/** A project or environment id in the body that is not the organization's. */
export function unknownTarget(path: 'projectId' | 'environmentId'): BadRequestException {
  return invalidField(
    path,
    path === 'projectId'
      ? 'No such project in this organization.'
      : 'No such environment in that project.',
  );
}

export function invalidCursor(): BadRequestException {
  return new BadRequestException({
    code: ErrorCode.BadRequest,
    message: 'This cursor is not valid; start again from the first page.',
  });
}
