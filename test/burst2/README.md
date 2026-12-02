# Round-two offline tests

Requires Node 24 (verified v24.22.0). Run from the repository root:

```sh
npm ci --ignore-scripts --omit=dev --legacy-peer-deps
timeout 180 taskset -c 0-3 nice -n 10 env OPENAI_API_KEY= OMP_NUM_THREADS=4 \
  node --max-old-space-size=2048 test/burst2/run-offline.cjs
```

The combined run preserves the reviewed selection in round one's runner and
adds these five files. It does not change any original test or production
file. The current base already contains round one. `--baseline` selects the
original 43 files; `--new-only` selects the five round-two files.
Dependencies must be installed before rerunning, because delivery removes
the job's node_modules and package cache. Do not omit optional dependencies:
pdfjs requires the optional canvas package on this runtime. No dev build is
needed and package manifests/lockfile stay unchanged.

| Group | Added cases |
| --- | ---: |
| Inbound adapters and HTTP body/form plumbing | 84 |
| Intake backoff, HTTP serialization/response handling, xfail helper | 48 |
| Configuration, storage, endpoint lifecycle, delivery payloads | 67 |
| Email worker, trace headers, intake delivery serialization | 31 |
| Total | 230 |

Of these, **227 are ordinary passing cases and 3 are strict expected failures**;
see [BUGS.md](BUGS.md). There are no new skips. Node counts strict expected
failures as passing wrapper tests; the report explicitly separates them.

The runner preloads `test/burst/offline.cjs` before discovery and imports. It
empties inherited `*_KEY`, `*_TOKEN`, `*_SECRET`, DB URLs and live-DNS flags;
it disables fetch, HTTP(S), network connects/listeners, TLS, UDP and DNS calls.
The new tests use synthetic messages, temporary fetch mocks restored by the
Node test context, and explicit transport/DB/filesystem dependency stubs.
Storage tests use in-memory fake files only. No real credentials, mailbox,
database, listener, external API, model service, or customer data is needed.

The unchanged Cloudflare worker is ESM inside a CommonJS npm package. The
fixture evaluates its exact source with `vm.SourceTextModule`, using the
original filename for native coverage. The runner supplies
`--experimental-vm-modules`. This avoids rewriting the worker or building
the production package. Direct per-file worker tests need that flag too.
The expected experimental warning is harmless.

Native coverage is for loaded `src` and `shared` modules, excluding tests and
dependencies. It is not complete repository coverage; unimported modules
remain unmeasured. Expected-failure executions count as exercised ranges,
not evidence that the desired behavior is correct. The delivery coverage
table gives per-module metrics and explicit exclusions.

DB fixtures verify argument binding, order, projection and decisions. They
do not establish real transactions, concurrent ownership or SQL validity.
Mock transports do not establish wire/provider compatibility. Actual
filesystem atomicity, DNS, SMTP/IMAP, deployment, n8n builds, DB integration,
OpenAPI mount/listener tests and real-mail fixtures remain outside this run.
No migrations or real service state are touched.

Each child has a 2 GB V8 old-space cap and a 15-second per-test timeout. Use
the outer timeout and CPU affinity above on the shared workshop. The host's
user-systemd bus was unavailable for a separate MemoryMax scope; this run
used the existing job scope plus these process limits.
