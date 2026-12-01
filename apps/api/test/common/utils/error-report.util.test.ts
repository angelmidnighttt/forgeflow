import { describe, expect, it } from '@jest/globals';
import type { ErrorContext } from '../../../src/common/types/ops.types.js';
import {
  asError,
  errorFingerprint,
  ErrorThrottle,
  firstAppFrame,
} from '../../../src/common/utils/error-report.util.js';

const http: ErrorContext = { kind: 'http', process: 'api', method: 'GET', route: '/api/v1/x' };

function thrownAt(line: number, message = 'boom'): Error {
  const error = new TypeError(message);
  error.stack = [
    `TypeError: ${message}`,
    '    at Object.parse (node:internal/json:1:1)',
    '    at handle (/app/node_modules/express/lib/router/layer.js:95:5)',
    `    at IncidentsService.update (/app/apps/api/dist/modules/incidents/incidents.service.js:${line}:17)`,
    '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
  ].join('\n');
  return error;
}

describe('firstAppFrame', () => {
  it('skips Node and node_modules, and drops the column', () => {
    expect(firstAppFrame(thrownAt(120).stack)).toBe(
      'IncidentsService.update (/app/apps/api/dist/modules/incidents/incidents.service.js:120)',
    );
    expect(firstAppFrame(undefined)).toBeUndefined();
  });
});

describe('errorFingerprint', () => {
  it('is the same for the same place, whatever the message says', () => {
    expect(errorFingerprint(thrownAt(120, 'id 1'), http)).toBe(
      errorFingerprint(thrownAt(120, 'id 2'), http),
    );
  });

  it('differs by place, route and kind of failure', () => {
    const base = errorFingerprint(thrownAt(120), http);
    expect(errorFingerprint(thrownAt(121), http)).not.toBe(base);
    expect(errorFingerprint(thrownAt(120), { ...http, route: '/api/v1/y' })).not.toBe(base);
    expect(errorFingerprint(thrownAt(120), { kind: 'outbox', process: 'worker' })).not.toBe(base);
  });

  it('takes things thrown that are not errors', () => {
    expect(asError('plain').message).toBe('plain');
    expect(errorFingerprint({ some: 'object' }, http)).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe('ErrorThrottle', () => {
  const HOUR = 60 * 60_000;

  it('sends the first occurrence, then counts the repeats until the hour is over', () => {
    const throttle = new ErrorThrottle(HOUR, 20);
    expect(throttle.decide('a', 0)).toEqual({ send: true, repeats: 0 });
    expect(throttle.decide('a', 1_000)).toEqual({ send: false });
    expect(throttle.decide('a', 2_000)).toEqual({ send: false });
    expect(throttle.decide('a', HOUR)).toEqual({ send: true, repeats: 2 });
    expect(throttle.decide('a', HOUR + 1)).toEqual({ send: false });
  });

  it('keeps errors apart', () => {
    const throttle = new ErrorThrottle(HOUR, 20);
    expect(throttle.decide('a', 0).send).toBe(true);
    expect(throttle.decide('b', 1).send).toBe(true);
  });

  it('sends no more than the limit an hour, and the held errors go out later', () => {
    const throttle = new ErrorThrottle(HOUR, 3);
    for (const key of ['a', 'b', 'c']) expect(throttle.decide(key, 0).send).toBe(true);
    expect(throttle.decide('d', 10)).toEqual({ send: false });
    expect(throttle.decide('d', 20)).toEqual({ send: false });
    expect(throttle.decide('d', HOUR)).toEqual({ send: true, repeats: 2 });
  });
});
