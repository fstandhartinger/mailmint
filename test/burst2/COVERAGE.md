# Round-two native coverage

Base: `078126da0bbe1fc05ba6c29ea6bb3d4f4a552208` (round one is already present).
Baseline: **828 cases, 815 pass, 13 existing skips, 0 fail**, 43 files.
Final: **1058 cases, 1045 pass, 13 existing skips, 0 fail**, 48 files.
Added: **230 cases = 227 ordinary passes + 3 strict expected failures**, 5 files.

Loaded-source totals: **74.28% → 76.47% lines** (+2.19 pp), **77.91% → 79.15% branches**, **71.86% → 74.42% functions**.
The >=150-case target is met.

Coverage uses Node v24.22.0 / V8 executable ranges, not Istanbul statements.
Only imported source appears in the totals; 14 additional modules change the denominator.
An em dash means not loaded, never 0% or implicitly 100%. Expected-failure
executions count as exercised ranges, not correctness of the desired behavior.

| Target module | Baseline line % | Final line % | Final branch % | Final function % |
| --- | ---: | ---: | ---: | ---: |
| `packages/api/src/delivery-payload.js` | — | 100.00 | 100.00 | 100.00 |
| `packages/api/src/webhook-endpoints.js` | 32.67 | 100.00 | 98.44 | 94.44 |
| `packages/intake/src/backoff.js` | — | 100.00 | 100.00 | 100.00 |
| `packages/intake/src/config.js` | — | 100.00 | 94.29 | 100.00 |
| `packages/intake/src/deliver.js` | — | 95.28 | 90.91 | 80.00 |
| `packages/intake/src/http.js` | — | 100.00 | 91.84 | 100.00 |
| `packages/intake/src/state.js` | — | 100.00 | 92.59 | 100.00 |
| `packages/smtpd/src/adapters/cloudflare.js` | — | 100.00 | 100.00 | 100.00 |
| `packages/smtpd/src/adapters/cloudmailin.js` | — | 100.00 | 77.78 | 100.00 |
| `packages/smtpd/src/adapters/generic.js` | — | 97.56 | 78.72 | 100.00 |
| `packages/smtpd/src/adapters/http.js` | — | 100.00 | 92.94 | 100.00 |
| `packages/smtpd/src/adapters/index.js` | — | 100.00 | 80.00 | 100.00 |
| `packages/smtpd/src/adapters/mailgun.js` | — | 100.00 | 80.00 | 100.00 |
| `packages/smtpd/src/received.js` | — | 100.00 | 94.74 | 100.00 |
| `packages/smtpd/src/worker/cloudflare-email-worker.js` | — | 100.00 | 92.59 | 100.00 |

Inventory: **111 source modules; 79 baseline loaded, 93 final loaded.**

Full per-module metrics and uncovered lines are in `baseline.log`, `verification.log`,
and machine-readable `coverage.json`.

## Boundaries and gaps

The new fixtures exercise form/body representations, binary preservation, recipient
normalization, provider adapter signatures and input shapes, HTTP event handling,
deadline/retry decisions, state-store persistence orchestration and fallback,
endpoint lifecycle/alias projection, delivery payload construction, and email-worker
streaming/status/forwarding behavior. All messages and credentials are synthetic.

DB/filesystem/transport mocks verify local decisions and arguments, not real SQL,
concurrency, filesystem durability, provider compatibility or deployment behavior.
No real database or socket listener is used. Original tests and source remain unchanged.

Not added in this slice: admin/dashboard handler coverage, OpenAPI mount/listener
coverage, intake connector and IMAP/mail.tm provider lifecycle integration, migrations,
SMTP listener/spool/TLS suites, n8n build/SDK tests, and live-mail/model accuracy scripts.
The brief was conservatively applied to the email-service modules present in this
repository. There are no new skips.

The baseline retains DB/concurrency, recovery-fixture, real-mail and live-DNS skips.
Existing round-one bug skips are retained as they stand in the current base.
API endpoint helpers were tested directly with a mocked DB rather than starting an HTTP app.
Cloudflare ESM uses unchanged source under vm.SourceTextModule with its original filename.
