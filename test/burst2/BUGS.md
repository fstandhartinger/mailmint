# Round-two offline findings

Base commit: `078126da0bbe1fc05ba6c29ea6bb3d4f4a552208`.
Only tests and test documentation change. These findings use synthetic inputs
and mocked boundaries; they make no claim about deployed behavior or impact.
The lead owns review and any subsequent production changes.

Run the three desired-behavior assertions directly:

```sh
timeout 60 taskset -c 0-3 nice -n 10 env OPENAI_API_KEY= OMP_NUM_THREADS=4 \
  node --max-old-space-size=2048 test/burst2/run-offline.cjs --diagnose
```

Observed exit: **1**, with exactly **3 assertion failures**. Node also reports
three passing file entries for files without matching test names; these are
not additional bug tests. Full output is in the delivered `known-bugs.log`.

Normal runs use strict expected failures: each desired assertion must produce
its specific `ERR_ASSERTION` and message. A pass (XPASS), unrelated runtime
exception, or different assertion fails the suite. Four tests independently
exercise these helper outcomes. These three entries are reported as passes by
Node, but are explicitly separated from ordinary passing cases in the result.

## MM2-001 — buffered adapter bodies bypass the byte limit

Location: `packages/smtpd/src/adapters/http.js`, `readBody`.
Test: `prebuffered bodies obey the same byte limit as streams`.

Synthetic reproduction:

```js
await readBody({ rawBody: Buffer.from('abcd') }, { maxBytes: 3 });
```

Observed: resolves with all four bytes. A stream with the same four bytes and
the same limit rejects with status 413, which a separate passing test checks.
Expected: enforce the selected byte limit for both representations. The early
return branches for Buffer/string/body/arrayBuffer inputs also bypass the
length check; the strict reproduction specifically covers `rawBody`.

This establishes an input-shape inconsistency in the helper. It does not
establish that a deployed request reaches that helper without another limit.

## MM2-002 — form parsing lowercases multipart boundary values

Location: `packages/smtpd/src/adapters/http.js`, `contentType` / `readForm`.
Test: `readForm preserves case-sensitive multipart boundary`.

A synthetic multipart body and its Content-Type both use boundary
`MixedCaseBoundary`. `readForm` returns no `message` field. Its `contentType`
helper lowercases the entire Content-Type before extracting the boundary,
so `parseMultipart` searches for a different byte sequence. Passing tests
check that `boundaryOf` itself preserves case and that lowercase multipart
forms retain text and binary bytes.

Expected: compare the media type without changing parameter values, and
retain the original boundary when parsing the body.

## MM2-003 — endpoint update differs from creation for short secrets

Location: `packages/api/src/webhook-endpoints.js`, `create` / `update`.
Test: `endpoint update enforces the create-time secret length`.

With a synthetic account-owned endpoint returned by the DB mock:

```js
await update(17, 'whe_synthetic', { secret: 'short' });
```

Observed: resolves and submits the supplied five-character secret in the
UPDATE parameters. Creation with the same supplied secret rejects with
`weak_webhook_secret` before a DB write; a passing test confirms this.
Expected: apply the same minimum length when changing an endpoint secret.
The reproduction checks the real update function with mocked DB reads and
writes; no endpoint is registered and no real signing secret is used.

This is a neutral validation-consistency finding. The lead should route any
security interpretation through the independent review required by the brief.
