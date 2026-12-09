# Load and soak testing

`test/load/load.cjs` starts the compiled server as a real child process on a throw-away database (own RSS, real sockets), drives a mixed workload with concurrent virtual users, samples memory / DB connections / `/health` latency from a separate thread, then waits for every background queue to drain and checks invariants.

```bash
npm run build
DATABASE_URL=postgresql://postgres:postgres@localhost:5442/postgres npm run load -- --seconds 60 --vus 24 --out report.json
```

Needs the same Postgres and MinIO as the e2e suite. Mix: 40% CSV->JSON with `save=true`, 15% PNG->JPEG, 10% SVG->PNG, 15% history list, 8% avatar upload, 7% `/auth/me`/profile PATCH, plus six administrator-initiated user deletions spread over the run. Throttling is raised so the app, not the limiter, is measured.

## What a run asserts / reports

- zero non-2xx responses and no server-side error log lines;
- `/health` stays up and fast while the app is busy;
- RSS first half vs second half (a leak shows as a steady climb);
- the save outbox, storage cleanup and deletion queues reach zero after the load stops, with `FAILED` saves and deletions at zero;
- no history rows are left for erased users.

## Reference results (one Windows laptop, local Docker Postgres/MinIO, not capacity planning)

| Run                | Requests         | Errors | RSS start / peak / end                                       | Drain of backlog             |
| ------------------ | ---------------- | ------ | ------------------------------------------------------------ | ---------------------------- |
| 60 s, 24 VUs       | 6.8k (113 req/s) | 0      | 267 / 529 / 392 MB                                           | 306 queued saves -> 0 in 9 s |
| 240 s soak, 16 VUs | 20.3k (85 req/s) | 0      | 221 / 573 / 417 MB (first half max 564, second half max 573) | 0                            |

Latency, 24 VUs: CSV->JSON p50 354 ms / p99 631 ms (CPU-bound in the worker pool), PNG->JPEG p50 59 ms, SVG->PNG p50 131 ms, history list p50 41 ms, `/health` p99 20 ms. Database connections peaked at 12.

## What the first run found (and was fixed)

- The save outbox processed 5 jobs per 5 s tick, so under load the backlog grew without bound (531 queued, 411 left after two minutes). Workers now claim batches, upload concurrently and keep draining within a tick, with a re-entrancy guard.
- The storage cleanup worker had the same shape (20 jobs per 10 s against about 7 new jobs/s from avatar replacements). Same fix.
