import { randomBytes } from 'node:crypto';

import type { FastifyReply } from 'fastify';

/**
 * Magic links arrive by GET, but a GET must never change state (mail
 * scanners and link prefetchers follow them). The link therefore opens this
 * inert page; the user presses the button and the page POSTs the same
 * challenge back to the same path. Nothing from the URL is templated into
 * the HTML - the script reads it from `location` - so there is no XSS sink.
 */
export function sendConfirmPage(res: FastifyReply, heading: string): string {
  const nonce = randomBytes(16).toString('base64');
  res.header('Content-Type', 'text/html; charset=utf-8');
  res.header('Cache-Control', 'no-store');
  res.header('Referrer-Policy', 'no-referrer');
  res.header('X-Frame-Options', 'DENY');
  res.header(
    'Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'`,
  );

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${heading}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style nonce="${nonce}">body{font:16px system-ui;max-width:28rem;margin:4rem auto;padding:0 1rem}button{font:inherit;padding:.6rem 1.2rem}</style>
</head><body><h1>${heading}</h1><p id="msg">Press the button to confirm.</p><button id="go" type="button">Confirm</button>
<script nonce="${nonce}">
const q = new URLSearchParams(location.search);
const msg = document.getElementById('msg');
const go = document.getElementById('go');
go.addEventListener('click', async () => {
  go.disabled = true;
  try {
    const r = await fetch(location.pathname, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: q.get('challengeId'), token: q.get('token') }),
    });
    msg.textContent = r.ok ? 'Confirmed. You can close this page.' : 'This link is invalid or has expired.';
    if (!r.ok) go.disabled = false;
  } catch {
    msg.textContent = 'Network error. Try again.';
    go.disabled = false;
  }
});
</script></body></html>`;
}
