/**
 * Confirm links carry `?challengeId=..&token=<secret>`; anything that records a
 * request URL (access logs, error logs, trace attributes) must drop the query
 * string and fragment so those secrets never reach a log or trace pipeline.
 */
export function stripQuery(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

/** Like {@link stripQuery} for an absolute URL (`url.full` / `http.url`). */
export function stripQueryFromAbsolute(url: string): string {
  return stripQuery(url) ?? url;
}
