# Native coordinator contract proof

The lifecycle differential suite and its `pi-junction.lifecycle.v1` fixtures are
unchanged by the public-event cutover. Presentation now uses
`pi-junction.presentation.v2`, with no v1 decoder or public event aliases.

## What each check proves

| Check                                                                              | Boundary proved                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `__tests__/native-presentation-parity.test.ts`                                     | Independent JS/Rust decoding, explicit fixture acceptance/rejection, normalized JSON, UTF-8 order and byte limits; deterministic source generations, revisions, collision fencing, leases and reconnects                                        |
| `__tests__/presentation-core.test.ts` and `__tests__/oracle/presentation-core.mjs` | Source identity and atomic source-state transitions, including notification-only sources and notification fencing without replacing statuses                                                                                                    |
| `__tests__/public-events-consumer.ts`                                              | Compile-only use of the real `/events` type export, explicit undefined, null rejection, no publisher routing or executable command text                                                                                                         |
| `__tests__/producer-native.test.ts`                                                | Raw public events through the real listener/store/client/native process into isolated fake cmux boundaries, with lifecycle status enabled/disabled, two sources, exact text, style reset, notification effects/FIFO/surface routing and cleanup |
| `__tests__/native-runtime.test.ts`                                                 | Lifecycle and presentation sharing one native coordinator; presentation keeps it alive after the lifecycle owner leaves                                                                                                                         |
| Native presentation/output/actor tests                                             | Status reconciliation, complete styled desired/attempted/acknowledged equality, retries, fair scheduling, pending notification capacity, FIFO, source-specific discard and single-attempt notification completion                               |

The shared JSON corpus is
`__tests__/wire-fixtures/public-events.json` (excluded from the package). Public cases have
`name`, `valid` and `input`; valid JSON payloads normalize unchanged. Empty public
status snapshots withdraw locally, so wire snapshots omit empty producer blocks.
`wireRejections` cases apply a patch to a valid envelope and assert the exact
rejection category, rather than only comparing two implementations that could
share a mistake. Descriptor/proxy/undefined cases require TypeScript ingress tests
because JSON cannot encode them. Isolated JSON surrogate escapes are explicitly
rejected by both implementations: serde rejects them during JSON parsing,
whereas JSON.parse permits strings that TS later rejects at field validation.
That malformed-input rejection category differs intentionally; valid surrogate
pairs still require identical accepted output. URL whitespace uses Unicode
White_Space, so U+00A0 is rejected but U+FEFF in an otherwise valid path is not
mistaken for whitespace or stripped.

The maximum-envelope check constructs 64 individually valid 8,192-byte producer
snapshots containing 512 entries total and proves they fit the 528 KiB request
bound. Field checks include multibyte exact/one-over cases and JSON escaping costs.
Producer order is UTF-8 byte lexical order, including BMP/astral pairs that differ
from JavaScript UTF-16 ordering. It is not a visible status-order guarantee.

The JS oracle is test-only source-state logic, not a second production coordinator
or a native output engine. Notification admission updates source revision/lease,
not status collections. The oracle does not duplicate the native notification
queue, effects dispatcher, status retries or fair actor scheduler. Those need
native actor and transport checks, not a claim of cross-language output parity.

## Fake boundaries versus native behavior

The producer integration test uses no real cmux socket or executable. Its status
fake records argv and rejects foreign keys/commands; its notification peer captures
one-shot v2 requests and returns matching-ID success with a nullable notification
ID. A held native completion proves later notifications remain FIFO, not coalesced.
Two originating surfaces must not route to the coordinator owner's surface.
Status events must not generate notifications.

Argv equality alone does not prove native status parsing or visual rendering.
cmux 0.65.2's parser treats `--`-leading values as options even after a bare `--`.
Public and wire validation reject only status values starting exactly `--`, using
`unsupported-native-value` locally. Boundary/recovery tests preserve the old
snapshot and prove later valid events continue. The shared corpus rejects this
prefix while preserving ordinary backslashes and nonleading option-like text.
Do not assert that adding `--` repairs it or broaden the text prohibition.
Native output doubles backslashes before CLI serialization. On macOS with the
installed CLI, a fixture captures its native status frames and parses them with
the source-faithful tokenizer/option parser, checking exact backslashes, quotes,
padding, Unicode, styling and 1,024-byte values. The fixture uses only its own
socket and synthetic password; it is not a visible-rendering test.

Likewise, `cmux rpc` internally retries some admission rejections. The existing
command runner intercepts only the exact actor-owned notification operation and
uses one bounded authenticated Unix connection, not that CLI path. Native tests
observe socket writes for capability/automation wrappers, password preflight,
auth denial, malformed/mismatched responses, EOF/timeout and overload rejection.
Client/native tests separately cover no reconnect/restart replay. No notification
may be retried after an ambiguous result. Integration and packed peers require
synthetic password auth and override all inherited credential/capability/origin
environment fields. Explicit passwords avoid reading the account state file.
Legacy keychain-only fallback is unsupported and fails closed; native authorization
is never bypassed.
Fake peers do not prove installed cmux authorization, native preferences/hooks,
permissions, desktop/sound effects, click behavior or rendering. No live cmux
mutation is required or implied by these checks.

ACKs mean in-memory source-state acceptance or transient notification admission,
never visible output. Status ownership and output state are memory-only; failed
status operations retry, ordinary shutdown attempts bounded tracked-key cleanup,
and abrupt coordinator loss can leave keys behind. Notifications have no durable
queue/retry. The 1,024 pending capacity is shared per workspace, active request
separate, with drop-new rejection and no eviction. Source shutdown discards only
that source's pending requests; coordinator shutdown discards all pending work.

## Reproduce after integrating bridge and native changes

From the package directory, with frozen repository dependencies and Rust 1.88+:

```sh
pnpm typecheck --pretty false
pnpm exec vitest run __tests__/presentation-core.test.ts \
  __tests__/native-presentation-parity.test.ts --reporter=json --maxWorkers=1 --minWorkers=1
pnpm test:native
pnpm build:native
pnpm exec vitest run __tests__ --reporter=json --maxWorkers=1 --minWorkers=1
pnpm lint
pnpm format:check
pnpm verify:native
pnpm pack:smoke
```

The parity driver builds its Rust example automatically. Runtime tests require
fresh packaged native artifacts built from the combined source, not a worker's
older digest. Packed smoke must check shipped declarations and type-only metadata,
new envelopes, source-scoped output, notification targets/effects and shutdown.
Pack smoke is a host check, not proof of both macOS release artifacts or live cmux.
It verifies the exact type-only export map and four shipped declarations, Node's
runtime-import rejection, v2 status/style replacement and a notification-only
second source. Its fake notification peer checks originating surfaces, all effect
booleans, omitted optional fields and one overloaded request without retry.
The peer also requires synthetic password preflight. Transport/authentication
changes require extending it explicitly, never replacing payload assertions with
a broad `rpc` command allowlist.
Restart all affected Pi sessions for the hard upgrade; a coordinator serving other
sessions survives an individual `/reload` and must not be treated as v2-compatible.

## Historical lifecycle checkpoint

The supplied archive at `42d545dd741ae1e29be2885df5d54f96c52f872e` (package
0.5.0) recorded 585 lifecycle differential cases. After `BUGS.md` fixes, it retained
580 unchanged comparisons and added five explicit old-bug-to-corrected-output
checks. These are archive-author results, not a claim that this patch's combined
checks have run. The archive host denied Unix socket creation, so pure actor proof
there did not establish all runtime/socket interoperability. Lifecycle fixtures,
ledger semantics and unrelated worktree/command behavior remain outside this cutover.
