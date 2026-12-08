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

import { httpInstrumentationOptions } from './redact-span';
import { registerTelemetry } from './telemetry-shutdown';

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
      new HttpInstrumentation(httpInstrumentationOptions),
      new FastifyInstrumentation(),
      new PgInstrumentation(),
      new AwsInstrumentation(),
    ],
  });
  sdk.start();

  // No signal handlers here: a process.once('SIGTERM') of our own removes
  // Node's default exit and, with nothing else listening, the process kept
  // serving until SIGKILL. Shutdown goes through Nest's shutdown hooks (see
  // TelemetryShutdown), which flush the SDK and then let the process exit.
  registerTelemetry(sdk);
}

export const telemetryEnabled = sdk !== undefined;
