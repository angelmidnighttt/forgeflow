// OpenTelemetry metrics of the demo app, exposed for Prometheus to scrape on their own port
// (/metrics, default 9464), apart from the app's traffic. The histogram reaches Prometheus as
// http_server_request_duration (_bucket, _sum, _count; in seconds, its # UNIT line says so), with
// the labels http_request_method, http_route and http_response_status_code: OpenTelemetry's HTTP
// semantic conventions, dots turned into underscores.
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

/** Seconds; fine enough around the 500 ms the latency alert watches. */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 10];

/**
 * Starts the meter provider and its Prometheus endpoint. Returns `observe`, to call once per
 * answered request, and `shutdown`.
 */
export function startTelemetry({ version, environment, port, host = '0.0.0.0' }) {
  const exporter = new PrometheusExporter({ port, host, withoutScopeInfo: true });
  const provider = new MeterProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: 'demo-app',
      [ATTR_SERVICE_VERSION]: version,
      'deployment.environment.name': environment,
    }),
    readers: [exporter],
  });
  const meter = provider.getMeter('forgeflow-demo-app');
  const duration = meter.createHistogram('http.server.request.duration', {
    unit: 's',
    description: 'Duration of HTTP server requests.',
    advice: { explicitBucketBoundaries: BUCKETS },
  });
  return {
    observe({ method, route, status, seconds }) {
      duration.record(seconds, {
        'http.request.method': method,
        'http.route': route,
        'http.response.status_code': status,
      });
    },
    shutdown: () => provider.shutdown(),
  };
}
