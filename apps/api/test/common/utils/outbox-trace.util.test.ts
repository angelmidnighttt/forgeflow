import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { context, propagation, trace, TraceFlags } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  TRACE_KEY,
  traceCarrierOf,
  withTraceContext,
} from '../../../src/common/utils/outbox.util.js';

const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const spanId = '00f067aa0ba902b7';

describe('trace context through the outbox', () => {
  it('leaves the payload alone when tracing is off', () => {
    expect(withTraceContext({ deliveryId: 'd' })).toEqual({ deliveryId: 'd' });
  });

  describe('with tracing on', () => {
    beforeAll(() => {
      context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
      propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    });

    afterAll(() => {
      propagation.disable();
      context.disable();
    });

    it('adds the traceparent of the active span, which the worker reads back', () => {
      const active = trace.setSpanContext(context.active(), {
        traceId,
        spanId,
        traceFlags: TraceFlags.SAMPLED,
      });
      const payload = context.with(active, () => withTraceContext({ deliveryId: 'd' }));
      expect(payload).toEqual({
        deliveryId: 'd',
        [TRACE_KEY]: { traceparent: `00-${traceId}-${spanId}-01` },
      });
      expect(traceCarrierOf(payload)).toEqual({ traceparent: `00-${traceId}-${spanId}-01` });
    });

    it('adds nothing outside a span', () => {
      expect(withTraceContext({ deliveryId: 'd' })).toEqual({ deliveryId: 'd' });
    });
  });

  it('reads no context from payloads without one, or with a malformed one', () => {
    expect(traceCarrierOf({})).toEqual({});
    expect(traceCarrierOf({ [TRACE_KEY]: 'x' })).toEqual({});
    expect(traceCarrierOf({ [TRACE_KEY]: { traceparent: 1, tracestate: 'a=b' } })).toEqual({
      tracestate: 'a=b',
    });
  });
});
