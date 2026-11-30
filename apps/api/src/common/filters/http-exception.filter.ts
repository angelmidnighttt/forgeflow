import {
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { ErrorCode, type ErrorBody } from '@forgeflow/contracts';
import type { Response } from 'express';
import type { RequestWithId } from '../types/http.types.js';
import { resolveRequestId } from '../utils/request-id.util.js';

const CODE_BY_STATUS: Record<number, ErrorCode> = {
  [HttpStatus.BAD_REQUEST]: ErrorCode.BadRequest,
  [HttpStatus.UNAUTHORIZED]: ErrorCode.Unauthorized,
  [HttpStatus.FORBIDDEN]: ErrorCode.Forbidden,
  [HttpStatus.NOT_FOUND]: ErrorCode.NotFound,
  [HttpStatus.CONFLICT]: ErrorCode.Conflict,
  [HttpStatus.PAYLOAD_TOO_LARGE]: ErrorCode.PayloadTooLarge,
  [HttpStatus.TOO_MANY_REQUESTS]: ErrorCode.RateLimited,
  [HttpStatus.SERVICE_UNAVAILABLE]: ErrorCode.ServiceUnavailable,
};

/**
 * Turns every thrown error into the shared error envelope:
 * `{ error: { code, message, requestId, details? } }`.
 * Unexpected errors are logged with their stack and returned as a generic 500, never leaking internals.
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<RequestWithId>();
    const res = http.getResponse<Response>();
    // A body that fails to parse is refused before the logger gives the request its id.
    const requestId = typeof req.id === 'string' ? req.id : resolveRequestId(req, res);

    const { status, body } = this.toErrorBody(exception, requestId);
    if (status >= 500) {
      this.logger.error(
        { err: exception, requestId },
        exception instanceof Error ? exception.message : 'Unhandled error',
      );
    }
    res.status(status).json(body);
  }

  private toErrorBody(
    exception: unknown,
    requestId: string | undefined,
  ): { status: number; body: ErrorBody } {
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const response = exception.getResponse();
      const custom =
        typeof response === 'object' && response !== null
          ? (response as { code?: unknown; message?: unknown; details?: unknown })
          : {};
      // A client error without a code of its own is still a client error, never INTERNAL_ERROR.
      const code =
        typeof custom.code === 'string'
          ? custom.code
          : (CODE_BY_STATUS[status] ?? (status < 500 ? ErrorCode.BadRequest : ErrorCode.Internal));
      // Body and URL decoding errors: their own message names parser internals.
      const message =
        exception.cause instanceof SyntaxError
          ? 'The request body is not valid JSON.'
          : exception.cause instanceof URIError
            ? 'The URL is not correctly encoded.'
            : typeof custom.message === 'string'
              ? custom.message
              : typeof response === 'string'
                ? response
                : exception.message;
      return {
        status,
        body: {
          error: {
            code,
            message,
            requestId,
            ...(custom.details === undefined ? {} : { details: custom.details }),
          },
        },
      };
    }
    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: {
        error: { code: ErrorCode.Internal, message: 'An unexpected error occurred.', requestId },
      },
    };
  }
}
