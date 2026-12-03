import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ErrorCode } from '@forgeflow/contracts';

export function workflowRunNotFound(): NotFoundException {
  return new NotFoundException({ code: ErrorCode.NotFound, message: 'Workflow run not found.' });
}

/** 409: the run ended, so it cannot be cancelled or signalled any more. */
export function workflowRunFinished(): ConflictException {
  return new ConflictException({
    code: ErrorCode.Conflict,
    message: 'The workflow run has already finished.',
  });
}

export function workflowRunNotFailed(): ConflictException {
  return new ConflictException({
    code: ErrorCode.Conflict,
    message: 'Only a failed workflow run can be retried.',
  });
}

/** 409: another unfinished run holds the run's concurrency key. */
export function workflowRunBusy(): ConflictException {
  return new ConflictException({
    code: ErrorCode.Conflict,
    message: 'Another run with the same concurrency key is still active. Wait for it to finish.',
  });
}

export function invalidWorkflowCursor(): BadRequestException {
  return new BadRequestException({ code: ErrorCode.BadRequest, message: 'Invalid cursor.' });
}
