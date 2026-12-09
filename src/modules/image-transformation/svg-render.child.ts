import { renderSvg, SvgRenderError } from './svg-render';
import type { SvgRenderRequest } from './svg-render';

/**
 * Entry point of the SVG rasteriser child process: one request in, one
 * response out, then exit. The parent kills this process if it overruns.
 */
export type SvgRenderResponse =
  | { ok: true; output: Uint8Array }
  | { ok: false; status: number; message: string };

function reply(response: SvgRenderResponse): void {
  process.send?.(response, () => process.exit(0));
}

process.on('disconnect', () => process.exit(1));

process.once('message', (request: SvgRenderRequest) => {
  renderSvg(request).then(
    (output) => reply({ ok: true, output }),
    (error: unknown) =>
      reply(
        error instanceof SvgRenderError
          ? { ok: false, status: error.status, message: error.message }
          : { ok: false, status: 500, message: 'Conversion failed' },
      ),
  );
});
