# Offline coverage extension

Run on Node 24 (verified: v24.22.0) from the repository root:

```sh
npm ci --ignore-scripts --omit=dev --legacy-peer-deps
node test/burst/run-offline.cjs --baseline
node test/burst/run-offline.cjs
```

Do not omit optional dependencies: pdfjs needs `@napi-rs/canvas` in this runtime.
The baseline uses existing tests only; the normal run adds the eight new test
files here. Both report native Node/V8 line, branch, and function coverage for
loaded `src` and `shared` modules, excluding dependencies. An unimported module
is absent from that report, not implicitly covered. Coverage counts executable
ranges according to Node; they are not Istanbul statement counts.

The preload clears inherited `*_KEY`, `*_TOKEN`, `*_SECRET`, database URLs, and
the live-DNS switch before imports. It blocks fetch, HTTP(S), socket connects,
listeners, TLS, UDP, and common DNS calls. Mocked fetch is installed only around
one awaited webhook attempt and restored in `finally`. Unit fixtures compile
the real production source with explicit dependencies and never replace shared
`require.cache` entries. No HTTP, database, storage, or model service is used by
the new cases. Synthetic strings and generated API keys stay in test memory;
no credentials are needed.

Existing Postgres/HTTP/listener/live-mailbox tests are deliberately excluded.
The runner selects parser/docs tests, API files without the integration helper
or `/app/packages/` paths (excluding listener-based admin-stats/openapi files),
intake forwarding/IMAP-wire tests, and SMTP address/spam/SPF/DKIM/DMARC tests.
It does not build the n8n package or run accuracy/corpus-fetch scripts.
Existing fixture-dependent and live-DNS skips remain visible.

Tests run sequentially with a 15-second per-test timeout and a 2 GB V8 old-space
cap per child. On the shared workshop, use an outer timeout, nice, and a
four-core affinity, for example:

```sh
timeout 180 taskset -c 0-3 nice -n 10 env OMP_NUM_THREADS=4 \
  node --max-old-space-size=2048 test/burst/run-offline.cjs
```

`BUGS.md` documents the five skipped regression assertions. Setting
`MAILMINT_RUN_KNOWN_BUGS=1` runs them as ordinary assertions, so each diagnosis
can be checked separately. No production code is changed.

The DB/queue mocks verify orchestration, inputs, and decisions. They do not prove
Postgres transactional behavior, actual concurrent ownership, DNS behavior, or
real provider/transport compatibility. Run the existing integration suites in
a separately approved test environment for those properties.
