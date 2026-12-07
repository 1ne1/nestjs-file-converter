/**
 * OpenTelemetry bootstrap. This module must be the very first import of
 * main.ts: the instrumentations patch `http`, `pg` and the AWS SDK as they
 * are first required, so anything loaded earlier would stay uninstrumented.
 * It therefore reads process.env directly (ConfigService does not exist yet);
 * the keys are still declared in config.validation.ts for documentation.
 */
import { AwsInstrumentation } from '@opentelemetry/instrumentation-aws-sdk';
import { FastifyInstrumentation } from '@opentelemetry/instrumentation-fastify';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';

let sdk: NodeSDK | undefined;

if (process.env.OTEL_ENABLED === 'true') {
  // Endpoint comes from OTEL_EXPORTER_OTLP_ENDPOINT (standard OTel env var);
  // http://localhost:4318 is the exporters' default.
  sdk = new NodeSDK({
    resource: resourceFromAttributes({
      'service.name': process.env.OTEL_SERVICE_NAME ?? 'nestjs-monolith',
      'deployment.environment': process.env.NODE_ENV ?? 'development',
    }),
    traceExporter: new OTLPTraceExporter(),
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter(),
        exportIntervalMillis: 15_000,
      }),
    ],
    instrumentations: [
      new HttpInstrumentation({
        // Health probes would otherwise dominate trace volume.
        ignoreIncomingRequestHook: (req) => req.url === '/health',
      }),
      new FastifyInstrumentation(),
      new PgInstrumentation(),
      new AwsInstrumentation(),
    ],
  });
  sdk.start();

  const shutdown = () => {
    void sdk?.shutdown().catch(() => undefined);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

export const telemetryEnabled = sdk !== undefined;
