import type { HttpInstrumentationConfig } from '@opentelemetry/instrumentation-http';

import { stripQuery, stripQueryFromAbsolute } from '@/core/http/safe-url';

type ApplyHook = NonNullable<
  HttpInstrumentationConfig['applyCustomAttributesOnSpan']
>;

/** Attributes that embed the request target (old and stable HTTP semconv). */
const ABSOLUTE_URL_ATTRIBUTES = ['url.full', 'http.url'] as const;
const TARGET_ATTRIBUTES = ['http.target'] as const;

/**
 * Rewrites the URL attributes the HTTP instrumentation recorded so no query
 * string (magic-link tokens) is exported. Runs when the span ends, and
 * `setAttribute` overwrites the value set at span start.
 */
export const redactHttpSpanUrl: ApplyHook = (span) => {
  const attributes = (
    span as unknown as { attributes?: Record<string, unknown> }
  ).attributes;
  if (!attributes) return;

  for (const key of ABSOLUTE_URL_ATTRIBUTES) {
    const value = attributes[key];
    if (typeof value === 'string') {
      span.setAttribute(key, stripQueryFromAbsolute(value));
    }
  }
  for (const key of TARGET_ATTRIBUTES) {
    const value = attributes[key];
    if (typeof value === 'string') span.setAttribute(key, stripQuery(value)!);
  }
  if (typeof attributes['url.query'] === 'string') {
    span.setAttribute('url.query', '[Redacted]');
  }
};

export const httpInstrumentationOptions: HttpInstrumentationConfig = {
  // Health probes would otherwise dominate trace volume.
  ignoreIncomingRequestHook: (req) => req.url === '/health',
  applyCustomAttributesOnSpan: redactHttpSpanUrl,
};
