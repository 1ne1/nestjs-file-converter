import { Injectable, OnApplicationShutdown } from '@nestjs/common';

/**
 * The OpenTelemetry SDK is started by tracing.ts, which must be the first
 * import of main.ts and has import side effects, so it registers itself here
 * and the rest of the app only depends on this side-effect-free module.
 */
interface Stoppable {
  shutdown(): Promise<void>;
}

let registered: Stoppable | undefined;

export function registerTelemetry(sdk: Stoppable): void {
  registered = sdk;
}

/** Flushes and stops the SDK; a no-op when telemetry is off. Never rejects. */
export async function shutdownTelemetry(): Promise<void> {
  const sdk = registered;
  registered = undefined;
  try {
    await sdk?.shutdown();
  } catch {
    // Telemetry must never block or fail the process shutdown.
  }
}

/**
 * Flushes telemetry as part of Nest's shutdown sequence (enableShutdownHooks),
 * so pools and connections close first and the process then exits through
 * Nest, instead of a signal handler of our own deciding when to exit.
 */
@Injectable()
export class TelemetryShutdown implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    await shutdownTelemetry();
  }
}
