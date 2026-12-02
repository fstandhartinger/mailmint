# Findings from offline unit tests

Base: see `BASE_SHA` in the delivery folder. Production code is unchanged.
Each finding has a skipped assertion with its BUG id. Set
`MAILMINT_RUN_KNOWN_BUGS=1` to execute these assertions; the five expected
failures were independently observed in `known-bugs.log`. These are local,
synthetic unit reproductions, with no external requests or service credentials.

## BUG-001: enum-array validation accepts an empty option list

Location: `packages/api/src/schema.js`, array item enum validation.

Minimal input to `validateSchema`:

```js
[{ name: 'a', type: 'array', items: { type: 'enum', options: [] } }]
```

Observed: returns a normalized schema with an empty options array. Top-level
enum validation rejects the analogous empty list; parser enum coercion cannot
produce a valid enum value from an empty list. Expected: reject this schema
at definition time. Reproduction: `schema enum arrays require usable options`.

## BUG-002: webhook verifier accepts a signed nonnumeric timestamp

Location: `packages/api/src/webhooks.js`, `verify`.

Local reproduction using only a synthetic signing secret:

```js
const header = hooks.sign('synthetic', '{}', 'NaN').header;
hooks.verify('synthetic', '{}', header); // true
```

Observed: the age comparison does not reject a timestamp whose numeric value
is NaN. Expected: reject a nonfinite timestamp before comparing its age.
This observation requires a correctly signed body and makes no claim about
any deployed receiver. Reproduction: `webhook verifier requires a finite timestamp`.

## BUG-003: valid UTF-8 containing U+FFFD is decoded as CP1252

Location: `packages/docs/src/plain.js`, `isValidUtf8` / `decodeText`.

```js
decodeText(Buffer.from('before � after'));
```

Observed: charset is reported as `windows-1252`; the valid replacement character
is changed into the CP1252 rendering of its UTF-8 bytes. Expected: preserve
valid UTF-8 text, including U+FFFD. Reproduction:
`UTF8 replacement character is preserved as valid text`.

## BUG-004: table header suffixing can overwrite a records value

Location: `packages/docs/src/tableshape.js`, `makeTable`.

```js
makeTable('csv', 0, ['a', 'a', 'a_2'], [['first', 'second', 'third']]);
```

Observed: headers become `['a', 'a_2', 'a_2']`, and the third value overwrites
the second in `records`. The raw row still has all three values. Expected:
unique record keys that retain all three cells. Reproduction:
`table headers remain unique after a generated suffix collides`.

## BUG-005: stateless parts input does not apply the raw-message byte cap

Location: `packages/api/src/api.js`, POST `/parse` handler.

With mocked config `maxRawBytes: 64`, raw MIME decoding to 65 bytes is rejected
with `too_large`, but `{ text: 'x'.repeat(65) }` reaches quota reservation and
the parser. Subject/text/HTML input is not checked against that per-message cap.
Expected: apply the documented message-size policy consistently to both forms.
The server's separate Express request-body cap still exists; this is a handler
unit observation, not a claim that the HTTP server accepts unlimited bodies.
Reproduction: `/parse parts obey the same byte cap as raw MIME`.

## Reproduction command

Run from the repository root after installing dependencies:

```sh
MAILMINT_RUN_KNOWN_BUGS=1 node --require ./test/burst/offline.cjs --test \
  --test-concurrency=1 \
  --test-name-pattern='schema enum arrays require usable options|webhook verifier requires a finite timestamp|UTF8 replacement character is preserved as valid text|table headers remain unique after a generated suffix collides|/parse parts obey the same byte cap as raw MIME' \
  test/burst/*.test.cjs
```

Observed exit code: 1. Five assertion failures, one per BUG id. Node also reports
four file-level passes for files without matching test names, so this diagnostic
run's headline count is nine, not five. The ordinary suite skips these five
assertions with reasons and passes.
