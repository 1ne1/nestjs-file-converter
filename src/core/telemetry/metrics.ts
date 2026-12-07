import { metrics } from '@opentelemetry/api';

// Instruments are no-ops until tracing.ts registers a MeterProvider, so
// recording is always safe, including in tests and with OTEL_ENABLED=false.
const meter = metrics.getMeter('app');

const conversionDuration = meter.createHistogram('conversion.duration', {
  description: 'Time spent converting an uploaded file or image',
  unit: 'ms',
});
const conversionCount = meter.createCounter('conversion.count', {
  description: 'Conversions by outcome',
});

export function recordConversion(attrs: {
  type: 'file' | 'image';
  source: string;
  target: string;
  status: 'success' | 'error';
  durationMs: number;
}): void {
  const { durationMs, ...labels } = attrs;
  conversionDuration.record(durationMs, labels);
  conversionCount.add(1, labels);
}
