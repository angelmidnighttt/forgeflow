import { Controller, Get, Inject, Req, Res, ServiceUnavailableException } from '@nestjs/common';
import { ErrorCode } from '@forgeflow/contracts';
import type { Request, Response } from 'express';
import { STREAM_HEARTBEAT_MS, STREAM_RETRY_MS } from '../../common/constants/stream.constants.js';
import { CurrentAuth } from '../../common/decorators/current-auth.decorator.js';
import { CurrentMembership } from '../../common/decorators/current-membership.decorator.js';
import { RequirePermission } from '../../common/decorators/require-permission.decorator.js';
import type { AuthContext } from '../../common/types/auth.types.js';
import type { MembershipContext } from '../../common/types/organization.types.js';
import { IncidentStreamService } from './incident-stream.service.js';

/**
 * GET /organizations/:orgId/stream: Server-Sent Events of the organization's incidents. The
 * access token goes in the Authorization header (read it with fetch, not EventSource). The
 * stream ends with `event: expired` when that token expires: connect again with a fresh one,
 * which also checks again that the caller is still a member.
 */
@Controller('organizations/:orgId/stream')
export class StreamController {
  constructor(@Inject(IncidentStreamService) private readonly stream: IncidentStreamService) {}

  @Get()
  @RequirePermission('incidents.read')
  async open(
    @CurrentMembership() membership: MembershipContext,
    @CurrentAuth() auth: AuthContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    let unsubscribe: () => void;
    try {
      unsubscribe = await this.stream.subscribe(membership.organizationId, (event) => {
        res.write(`event: incident\ndata: ${JSON.stringify(event)}\n\n`);
      });
    } catch {
      throw new ServiceUnavailableException({
        code: ErrorCode.ServiceUnavailable,
        message: 'Live updates are unavailable right now; try again shortly.',
      });
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // Proxies that buffer responses (nginx and the like) would otherwise hold events back.
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write(`retry: ${STREAM_RETRY_MS}\n: connected\n\n`);

    const heartbeat = setInterval(() => res.write(': ping\n\n'), STREAM_HEARTBEAT_MS);
    const expiry = setTimeout(
      () => {
        res.write('event: expired\ndata: {}\n\n');
        res.end();
      },
      Math.max(0, auth.expiresAt.getTime() - Date.now()),
    );
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(expiry);
      unsubscribe();
    };
    req.on('close', close);
    res.on('close', close);
  }
}
