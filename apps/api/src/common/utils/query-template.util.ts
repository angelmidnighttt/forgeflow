import { TEMPLATE_PLACEHOLDER } from '@forgeflow/contracts';
import type { FilledTemplate, TemplateContext } from '../types/telemetry.types.js';

/**
 * A value made safe inside a double-quoted string of PromQL, LogQL or TraceQL: backslashes,
 * quotes and line breaks escaped, so a label value cannot end the string and change the query.
 * (Templates put placeholders inside double quotes: {job="{{label.job}}"}.)
 */
export function escapeQueryString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

/** The value of one placeholder ("project", "label.service"…), if the incident has one. */
function valueOf(name: string, context: TemplateContext): string | undefined {
  if (name === 'project') return context.project;
  if (name === 'environment') return context.environment ?? undefined;
  if (name === 'alertname') return context.alertname ?? undefined;
  const label = name.slice('label.'.length);
  return Object.hasOwn(context.labels, label) ? context.labels[label] : undefined;
}

/**
 * `query` with its placeholders replaced by the incident's values, escaped. A placeholder without
 * a value (a label the alert does not have, an incident with no environment, a manual incident's
 * alert name) makes the whole query not run: an empty value would match far more than meant.
 */
export function fillTemplate(query: string, context: TemplateContext): FilledTemplate {
  const missing = new Set<string>();
  const filled = query.replace(
    new RegExp(TEMPLATE_PLACEHOLDER.source, 'g'),
    (whole, name: string) => {
      const value = valueOf(name, context);
      if (value === undefined || value === '') {
        missing.add(name);
        return whole;
      }
      return escapeQueryString(value);
    },
  );
  return missing.size > 0 ? { ok: false, missing: [...missing] } : { ok: true, query: filled };
}
