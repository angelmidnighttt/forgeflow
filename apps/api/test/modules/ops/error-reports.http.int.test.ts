import {
  BadRequestException,
  Controller,
  Get,
  Module,
  ServiceUnavailableException,
  type INestApplication,
} from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { ErrorCode } from '@forgeflow/contracts';
import { createApp } from '../../../src/app.factory.js';
import { Public } from '../../../src/common/decorators/public.decorator.js';
import { ErrorReporterService } from '../../../src/modules/ops/error-reporter.service.js';
import { client, envFor, uniqueEmail } from '../../support/http.js';
import { countEmailsTo, testSmtpUrl, waitForEmailTo } from '../../support/mailpit.js';

/** Routes that fail on purpose. */
@Public()
@Controller('test-errors')
class FailingController {
  @Get('boom/:id')
  boom(): never {
    throw new TypeError('kaboom');
  }

  @Get('bad')
  bad(): never {
    throw new BadRequestException({ code: ErrorCode.BadRequest, message: 'nope' });
  }

  @Get('unavailable')
  unavailable(): never {
    throw new ServiceUnavailableException({
      code: ErrorCode.ServiceUnavailable,
      message: 'later',
    });
  }
}

@Module({ controllers: [FailingController] })
class FailingModule {}

const operator = uniqueEmail();
let app: INestApplication;

beforeAll(async () => {
  app = await createApp(envFor({ SMTP_URL: testSmtpUrl(), OPS_ALERT_EMAILS: [operator] }), {
    imports: [FailingModule],
  });
  await app.init();
});

afterAll(async () => {
  await app.close();
});

const settle = () => app.get(ErrorReporterService).flush(5_000);

describe('error emails to the operators', () => {
  it('email an unexpected 500 once, with the request id and how to find its logs', async () => {
    const res = await client(app)
      .get('/api/v1/test-errors/boom/1')
      .set('X-Request-Id', 'ops-test-1')
      .expect(500);
    expect(res.body.error).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred.',
      requestId: 'ops-test-1',
    });

    const email = await waitForEmailTo(operator, { subject: 'kaboom' });
    // The route pattern, not the id of this request.
    expect(email.Subject).toBe(
      '[ForgeFlow] 500 GET /api/v1/test-errors/boom/:id: TypeError: kaboom',
    );
    expect(email.Text).toContain('request ops-test-1');
    expect(email.Text).toContain('forgeflow-logs ops-test-1');
    expect(email.Text).toContain('at FailingController.boom');

    // The same error again (another id): counted, not emailed.
    await client(app).get('/api/v1/test-errors/boom/2').expect(500);
    await settle();
    expect(await countEmailsTo(operator)).toBe(1);
  });

  it('send nothing for client errors and deliberate 5xx answers', async () => {
    await client(app).get('/api/v1/test-errors/bad').expect(400);
    await client(app).get('/api/v1/test-errors/unavailable').expect(503);
    await client(app).get('/api/v1/no-such-route').expect(404);
    await settle();
    // Still only the email of the first test.
    expect(await countEmailsTo(operator)).toBe(1);
  });
});
