import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ErrorCode } from '@forgeflow/contracts';

export function datasourceNotFound(): NotFoundException {
  return new NotFoundException({ code: ErrorCode.NotFound, message: 'Datasource not found.' });
}

export function queryTemplateNotFound(): NotFoundException {
  return new NotFoundException({ code: ErrorCode.NotFound, message: 'Query template not found.' });
}

/** 409: an investigation of the incident is still gathering evidence. */
export function investigationInProgress(): ConflictException {
  return new ConflictException({
    code: ErrorCode.Conflict,
    message: 'Evidence is already being gathered for this incident. Wait for it to finish.',
  });
}

export function tooManyTemplates(max: number): ConflictException {
  return new ConflictException({
    code: ErrorCode.Conflict,
    message: `A project has at most ${max} query templates. Remove one first.`,
  });
}

/** 400 like a failed validation, for one field. */
export function invalidField(path: string, message: string): BadRequestException {
  return new BadRequestException({
    code: ErrorCode.ValidationFailed,
    message: 'Request validation failed.',
    details: [{ path, message }],
  });
}
