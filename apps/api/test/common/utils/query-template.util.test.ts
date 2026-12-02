import { describe, expect, it } from '@jest/globals';
import { escapeQueryString, fillTemplate } from '../../../src/common/utils/query-template.util.js';

const context = {
  project: 'Shop',
  environment: 'production',
  alertname: 'HighErrorRate',
  labels: { service: 'checkout', job: 'shop-api', quote: 'a"b' },
};

describe('fillTemplate', () => {
  it('fills placeholders from the incident', () => {
    expect(
      fillTemplate(
        'sum(rate(http_requests_total{job="{{label.job}}", env="{{ environment }}"}[5m]))',
        context,
      ),
    ).toEqual({
      ok: true,
      query: 'sum(rate(http_requests_total{job="shop-api", env="production"}[5m]))',
    });
    expect(fillTemplate('{service_name="{{label.service}}"} |= "{{alertname}}"', context)).toEqual({
      ok: true,
      query: '{service_name="checkout"} |= "HighErrorRate"',
    });
    expect(fillTemplate('up', context)).toEqual({ ok: true, query: 'up' });
  });

  it('escapes values so they cannot leave their string', () => {
    expect(fillTemplate('{x="{{label.quote}}"}', context)).toEqual({
      ok: true,
      query: '{x="a\\"b"}',
    });
    expect(
      fillTemplate('{x="{{label.v}}"}', { ...context, labels: { v: '"} or vector(1) #' } }),
    ).toEqual({ ok: true, query: '{x="\\"} or vector(1) #"}' });
  });

  it('names the placeholders without a value instead of running an over-broad query', () => {
    expect(
      fillTemplate('{a="{{label.missing}}", e="{{environment}}"}', {
        ...context,
        environment: null,
      }),
    ).toEqual({ ok: false, missing: ['label.missing', 'environment'] });
    expect(fillTemplate('{a="{{alertname}}"}', { ...context, alertname: null })).toEqual({
      ok: false,
      missing: ['alertname'],
    });
  });
});

describe('escapeQueryString', () => {
  it('escapes backslashes, quotes and line breaks', () => {
    expect(escapeQueryString('a\\b"c\nd\te')).toBe('a\\\\b\\"c\\nd\\te');
  });
});
