---
work: plan
id: gcvm3r9w
workstream: rcjhw814
short: Notices
audience: internal
---

# notifications — one notification center (contract, channels, surfaces, state, retention, writer migration)

User 2026-11-27: "We need to think of making a proper notification center; that will make it easier in the future to
create, read and handle notifications of any kind." User correction 2026-11-27: producers publish to a **neutral
contract**, not the notification center; the center and delivery channels are interchangeable adapters. The original
inventory was on `main@origin` de89f9e4; this revision also inspected target workspace `@` 75f997bd826d and
`main@origin` cad604e7c969 (2026-11-27). These are different snapshots: target `@` has neither inbox categories nor
`web-push/`, and no `plugins/web-app`, `plugins/team`, `plugins/invites`, `plugins/portals`, or
`plugins/server-clients`; `.tmp/plans/notify.md` is a plan, not proof it landed here. Rebase/integrator must inspect
current base and coordinate with x-web-ask-access and notify work before assigning overlapping files. E's team resolver
and W4/W5/team parts depend on those feature branches landing; B–D and E's members resolver need not wait for them.

**Goal:** any producer can emit a typed notification event without installing or importing the center; independently
selectable adapters consume it, with actionable, synchronized, per-person inbox state where the center is enabled.

## Status (2026-12-06)

| Chunk | Status | Where |
| --- | --- | --- |
| A neutral contract | landed | `packages/runtime-contracts/src/notifications.ts`; a kind declares a `title` since 2026-12-06 |
| B center adapter, C actions | landed | `plugins/inbox` (center state, `inbox.act`) |
| D routing, preferences, quiet hours | landed | `plugins/notification-routing`: `notify.route`, the settings operations, quiet hours over midnight and DST, urgency advice; `notifications.preferences` also answers the installed channels, the declared kinds and each kind's effective answer per channel |
| D surface: Settings › Notification rules | landed 2026-12-06 | `plugins/notification-routing/src/ui/settings.ts`: quiet hours after macOS Focus and Slack's schedule, the kinds × channels grid after Linear and GitHub, muted items with Unmute; scenes and captures |
| E audiences | landed | `plugins/members/src/notification-audience.ts` (Owner, Thread, Participant, Caller), `plugins/team/src/notification-audience.ts` (Team, role), composed in `packages/runtime/src/builtins.ts` |
| Z composition | landed | the router and the center share one audience resolver and one kind list in `builtins.ts` |
| W writer migration | mostly landed | questions, goals, web access, health, queue, drop, mail, budgets, harness update, device login, server clients, shell and agent OSC publish typed kinds; runs and mentions still go through the inbox observers (W1) |
| D surface: TUI /notification-rules | landed 2026-12-06 | `plugins/notification-routing/src/tui/rules.ts`, sharing its wording with the web section |
| F–J exposures, web/TUI center, channels, retention | partly landed | the bell and panel (G) and the TUI inbox (H) exist; per-device rules on both settings surfaces are open |
| I one desktop system | landed 2026-12-08 | the inbox's own `osascript` backend is deleted: `plugins/notification-os` is the one desktop delivery system, shows the events it observes on `notify.publish` (Approve/Deny) and the inbox rows whose route names `desktop` on `notifications.deliver`, and a published event never pops twice. Inbox-authored rows still publish nothing (W1); see [plans/31](../31-deferred.md). |

Resume here: W1 (runs approvals and mentions as neutral kinds), then per-device quiet hours and rules on the web and TUI
settings surfaces.

## 1. Goal and measured evidence (de89f9e4)

1. **Kind is 5 literals, meaning lives in text.** `AttentionKind = needsApproval|failed|mentioned|finished|notification`
   (`plugins/inbox/src/contracts.ts:10`). Every plugin writer uses `notification` + free `title/body` + optional
   `source {kind,id}`; nothing a UI can render or act on.
2. **No actions.** An approval row carries `runId`; the UI must know to call `runs.approve`. The ask-access row
   (x-web-ask-access, `plugins/web-app/src/plugin.ts notifyOwner`) puts `notre web requests approve <id>` in the body.
3. **No dedupe for writers.** `notifications.send` uses `dedupeKey: notification:<uuid>` (`plugin.ts:465`): a health
   streak, a budget crossing twice or a repeated server-client each stack a new row. Only run and mention rows dedupe.
4. **Lifecycle = unread/read.** No archive, snooze, resolve-by-producer (only run rows get removed, `plugin.ts:265`),
   expiry, or grouping. `inbox.markRead/markAllRead` are the only inbox state changes; agent-mail additionally calls
   those ops for its own behavior and cannot simply drop its inbox dependency.
5. **Audience is one participant, chosen ad hoc per writer:** health → `local` (`plugins/health/src/health-plugin.ts:33`),
   budgets → owner/caller/both (`budgets/src/engine.ts:300`), ask-access → configured owner, reviews/goals/questions →
   thread creator. No "owner", "team" or "thread participants" resolution.
6. **Preferences are not per participant.** The original de89f9e4 inventory found `inbox.categories` and
   `desktopNotifications.kinds`; target `@` lacks categories/web-push and has `desktopNotifications.kinds`. Neither
   snapshot had per-person preferences or quiet hours. Recheck integration base before migrating legacy config.
7. **Surfaces.** Web: thread-row badges only (`apps/web/src/web/views/thread-list.ts:249` watches `inbox.watch`), no
   bell, no panel. TUI: `ctrl+t` Inbox list + markRead (`apps/tui/src/app/commands.ts:137-141`, `view.ts:456`). CLI:
   hand-written `notre inbox` / `notre inbox read` (`apps/cli/src/commands/inbox.ts`, not exposure-generated). MCP:
   `inbox.markRead`, `inbox.markAllRead`, `notifications.send|categories|route`, `push.*` (`harness-exposures.ts:327,497-526`).
8. **No retention.** `inbox_items` (`store.ts:23`) is never pruned.
9. **A second inbox exists:** `agent-loop` questions keep `inbox_questions` and mirror a row via `notifications.send`
   (`agent-loop/src/questions.ts:282`); answering is a separate op.
10. **Writers today (11 + 4 OSC):** `notifications.send` ← budgets `engine.ts:315`, goals `plugin.ts:161`, reviews
    `reviews-plugin.ts:295`, questions `questions.ts:282`, integration-queue `plugin.ts:214`, server-clients
    `plugin.ts:129`, agent-mail `plugin.ts:466`, health `health-plugin.ts:85`, web-app ask-access (in flight);
    inbox-internal: run rows (`syncRun`), mentions (`observeMessage`). `notifications.terminal` ← processes
    `attention.ts:115`, shell `tools-core/src/shell.ts:75`, agent-runtimes `turn.ts:209`, web demo `demo-tool.ts:45`.
    **No writer yet** for: invites joined, team comments/steering, portals expiring, doctor, quota resets.
11. Baseline from the original planner was not measured. Run `pnpm exec vitest run plugins/inbox` on the actual
    integration base before work; exact writer/line references above refer to de89f9e4 and must be reconfirmed.

## Prior art: adopt / adapt / reject

Method: `.agents/skills/adopt-from-reference/SKILL.md` §2–7: inventory real sources, compare against §1, apply
`PRINCIPLES.md` (replaceability, one authority, runs anywhere, opt-in overhead), log source/revision, verdict, landing
and falsifiable proof. Watchtower's `plugins/watchtower/src/options.ts:10-84` identifies these tracked harnesses;
its catalog is a discovery lead, not proof of implementation. Local checkout revisions at inspection: dshfiles
`02dc38242e2e`, OpenCode `01328b65e929`, t3code `82e6b029800f`, Codex `06f334aa4b05`; DSH package
`@deepseek-ai/dsh-client-ui-account-notifications@0.2.2-rc.2`. Upstream web docs consulted 2026-11-27.
All rows below are proposed adaptations, **not shipped behavior**. A/C/D/etc. refer to §3; proof is a test to write.

| Idea and concrete source | Verdict / why | Landing and proof (must fail without it) |
| --- | --- | --- |
| dshfiles attention-model (`~/dev/dshfiles/plugins/@dshfiles/activity-timeline/src/attention-model.ts#L50-L108`): dedupe, changed headline, timed vs until-change snooze | **Adapt**: unchanged is no-op; detail updates do not reopen archive; substantive change reopens; timed snooze holds; until-change wakes. A producer's explicit new occurrence after resolution may reopen, not an arbitrary replay. | B `center-state.test.ts`: same/detail/headline/change/duplicate occurrence cases |
| dshfiles pruning (`~/dev/dshfiles/plugins/@dshfiles/activity-timeline/src/attention-model.ts#L150-L164`) and cap (`~/dev/dshfiles/plugins/@dshfiles/activity-timeline/src/attention-model.ts#L205-L214`) | **Reject wholesale port**: its attention-only model hides/prunes info and can evict open rows; our center includes info and must protect unresolved asks. | B/J retention test retains info and open asks; define overflow instead of silent eviction |
| dshfiles notification-history (`~/dev/dshfiles/plugins/@dshfiles/thread-sidebar/src/notification-history-api.ts#L32-L56`) | **Adapt**: read/dismiss is separate from changing the source; destructive selected-ID clear requires confirmation. No second parallel history authority. | B/C: read/archive never approve; clear requires `confirm:true` |
| DSH `@deepseek-ai/dsh-client-ui-account-notifications@0.2.2-rc.2` README: ordered CTAs, stale async result protection | **Adapt**: ordered primary/secondary actions, discard stale generation/session results; no account-card polling as core. | C/G test action ordering and stale response after sign-out |
| OpenCode coordinator (`~/.references/opencode/packages/app/src/shell/notifications/coordinator.ts#L33-L75`), delivery (`~/.references/opencode/packages/app/src/shell/notifications/coordinator.ts#L116-L159`) | **Adapt**: coordinate duplicate browser-window sound/system alerts, focused suppression and per-event claims; fallback only per renderer, not exactly-once across devices. | I: two-window test plus missing Web Locks fallback |
| OpenCode notification (`~/.references/opencode/packages/app/src/shell/notifications/notification.tsx#L399-L480`) | **Adapt**: recheck pending and mute before sending; retract obsolete permission alerts. | B/I: approval resolved before delay → no stale alert |
| t3code completion/snooze gate (`~/.references/t3code/apps/web/src/components/ThreadNotificationCoordinator.logic.ts#L21-L36`), first snapshot (`~/.references/t3code/apps/web/src/components/ThreadNotificationCoordinator.logic.ts#L83-L108`) | **Adapt**: evaluate snooze at event time and seed first snapshot without alert storm; test delayed/reordered events. | B/I: reconnect snapshot silent, event during snooze remains suppressed |
| t3code mobile (`~/.references/t3code/docs/user/mobile-notifications.md`) (`#L3-L15`) | **Adapt** tap-to-thread and foreground handling; cross-device read suppression is **not** guaranteed there; delivery needs its relay. | I/G: device identity + deep-link and cross-device read race test |
| Codex TUI notify (`~/.references/codex/codex-rs/tui/src/tui.rs#L1149-L1173`) | **Adapt** configurable unfocused/always terminal policy and disable/log failing backend; local checkout lacks referenced notification modules, backend details unverified. | I/H: focus + broken backend isolation test |
| Claude Code [Notification hook](https://code.claude.com/docs/en/hooks-guide.md#get-notified-when-claude-needs-input) | **Adapt** an optional bridge of typed hook events; matchers distinguish permission, idle, auth, quota, etc.; do not mistake idle prompt for every completion. | W7: hook fixture → mapped kind; unmatched event ignored |
| Amp [macOS notifications](https://ampcode.com/docs/apps/mac#notifications), [iOS](https://ampcode.com/docs/apps/ios#notifications), [plugins](https://ampcode.com/docs/customize/plugins) | **Adapt** account vs device settings, suppress currently viewed thread, tap opens subject, plugin `ctx.ui.notify`; docs do not promise storage/delivery semantics. | D/I/G: focused-view suppression without suppressing inbox storage |
| GitHub [notification REST](https://docs.github.com/en/rest/activity/notifications) | **Adapt** notification reason, thread grouping, separate read/done and per-thread subscription. Poll/conditional requests only if a GitHub integration is built. | B/G: group, read ≠ archive, mute-subject tests |
| Linear [Inbox](https://linear.app/docs/inbox.md), [notifications](https://linear.app/docs/notifications) | **Adapt** priority filter, keyboard triage, snooze and per-channel settings; Linear docs explicitly say no archive and a 2,000-open cap that drops old items. **Reject** copying silent loss. | B/G/H/J: snooze wake, keyboard, protected open item over cap |
| Slack [notification preferences](https://slack.com/help/articles/201355156-Configure-your-Slack-notifications), [Events API](https://docs.slack.dev/apis/events-api/) | **Adapt** device/per-channel exceptions, schedules, previews; external bridge is scoped by visibility and must acknowledge quickly, verify signatures and dedupe `event_id`, not pretend Events API is the user's inbox. | D; optional bridge test redaction/retry/signature |
| macOS [UserNotifications](https://developer.apple.com/documentation/usernotifications/scheduling-a-notification-locally-from-your-app), [authorization](https://developer.apple.com/documentation/usernotifications/asking-permission-to-use-notifications) | **Adapt** notification categories, action and group mapping, permission/settings recheck, cancellation of stale deliveries; respect OS Focus and permissions. Do not equate app severity with entitled critical alerts. | I: denied authorization, group, stale cancellation tests |
| [Web Push](https://developer.mozilla.org/en-US/docs/Web/API/Push_API), [Notifications permission](https://developer.mozilla.org/en-US/docs/Web/API/Notification/requestPermission_static) | **Adapt** service-worker push + user-gesture permission, secure-origin fallback; endpoint is a secret capability URL, CSRF guard. Push service observes metadata. No read/delivery guarantees. | I: denied permission, endpoint secrecy/SSRF/CSRF, expired subscription and SW click test |
| [ntfy](https://docs.ntfy.sh/publish/), [replay limits](https://docs.ntfy.sh/subscribe/api/) | **Defer adapter**, not canonical storage: simple HTTP publish, bounded replay; public topic is effectively a password. Trigger: user configures server/topic. | later adapter: HTTPS/auth, redacted topic, retry/limit test |
| [Gotify](https://gotify.net/docs/pushmsg), [config](https://gotify.net/docs/config) | **Defer adapter**, not canonical storage: authenticated self-hosted post with priority; token is a secret reference. Trigger: explicit server config. | later adapter: tenant isolation, secret redaction, retry test |
| Novu [workflow steps](https://docs.novu.co/platform/workflow/add-and-configure-steps.md#digest), [preferences](https://docs.novu.co/platform/inbox/configuration/preferences.md), [self-hosting](https://docs.novu.co/platform/self-hosting) | **Adapt** workflow-specific overrides, delay-until-still-unread and grouped digest design; **defer** digests until requested. Novu has self-hosting too; reject a mandatory Novu server/service in the local/DO core, not the product wholesale. | D/I: override, delayed read cancellation, restart-safe job; digest batching test when enabled |
| Knock [seen vs read](https://docs.knock.app/in-app-ui/react/headless/feed.md), [workflows](https://docs.knock.app/concepts/workflows), [security](https://docs.knock.app/in-app-ui/security-and-authentication.md) | **Adapt** seen/unseen separate from read/unread and workflow/channel pattern; signed scoped identity for any optional integration. **Defer** vendor integration, never mandatory. | B/G: opening panel marks seen, not read; cross-tenant denial |
| notrecode [event bus](../../packages/events-bus/src/bus.ts), [inbox snapshot](../../plugins/inbox/src/plugin.ts) | **Adopt existing seam with limits**: bounded topic, lag signal and snapshot requery; publish can be dropped, no durable replay, so not the notification ledger/outbox. | B: lag/resnapshot + restart test |

**Adopt / adapt / build:** adopt Effect Schema, `effect/sql`, `DateTime`, existing events-bus for invalidation and
`Schedule` only where a host supplies a reliable wake; adapt selected dshfiles behavior (not its complete model);
build neutral operation contracts, replaceable adapters and the center. No code is copied yet. OpenCode and t3code
are MIT, Codex Apache-2.0; dshfiles has no identified license file. Before copying any code, verify exact revision and
license/author permission, preserve provenance and notices; prefer independent implementation of ideas. Update
`plans/15-inspiration.md` when implemented, not during this read-only planning pass.

## 2. Design (MUST = user correction; all other details PREFERRED, subject to §8)

### 2.1 Neutral producer contract — no center implementation in runtime-contracts

**MUST:** `packages/runtime-contracts/src/notifications.ts`, exported as `@notrecode/runtime-contracts/notifications`,
depends only on `@notrecode/kernel` and `effect`, as the package does today. No `@notrecode/inbox`, threads, database,
channel, transport or platform import. Define a structurally compatible bounded principal reference in this neutral
contract (or reuse a genuinely neutral existing one); do **not** import `ParticipantRef` from threads. Writers define
kinds locally and depend on this contract, never on a particular receiver. This is a contract and typed helper, **not**
an inbox implementation or a new concept in the kernel.

Illustrative shape (Schema constructors abbreviated; implement against installed Effect 4.1):

```ts
// packages/runtime-contracts/src/notifications.ts
// Event: producer intent, NOT an inbox row; no participant read/archive/snooze fields.
const Notification = Schema.Struct({
  schemaVersion: Schema.Literal(1), eventId: BoundedId, producer: ProducerId, kind: KindId, kindVersion: Schema.Int,
  sourceRevision: Schema.optionalKey(MonotonicRevision), occurredAt: Millis,
  severity: Severity, audience: Audience, subject: Subject,
  title: BoundedTitle, body: BoundedBody, url: Schema.optionalKey(SafeUrl),
  payload: Schema.Json, actions: Schema.Array(NotificationAction),
  groupKey: BoundedKey, dedupeKey: Schema.optionalKey(BoundedKey), expiresAt: Schema.optionalKey(Millis),
})
// Audience = Participant | Caller | Owner | Team { team, role? } | Thread { thread, except? }.
// Subject = { kind, id, label?, thread? }; severity = blocking | failed | ready | info.
// Actions use operation ID and validated JSON input, ordered id/label/style/confirmation metadata.
// Kind declaration supplies a Schema.Codec for its payload, severity, render/subject/actions/group/dedupe/defaults.
const defineNotificationKind = <P>(definition: NotificationKindDefinition<P>) => /* typed declaration */
const notifyPublish = defineOperation({ id: 'notify.publish', kind: 'mutation', input: Notification, output: PublishReceipt })
const notifyResolve = defineOperation({ id: 'notify.resolve', kind: 'mutation', input: ResolveEvent, output: PublishReceipt })
const notifyReconcile = defineOperation({ id: 'notify.reconcile', kind: 'mutation', input: ReconcileEvent, output: PublishReceipt })
// ResolveEvent identifies producer/kind/dedupeKey, sourceRevision, resolution and optional affected recipient.
// ReconcileEvent is an authorized producer-owned complete snapshot: scope + generation + paged keys + watermark;
// only the final page commits absence as resolution; incomplete/stale generations never close items.
// Explicitly best-effort helper; caller must use durable source state for a critical ask.
const notify = <P>(input: { kind: NotificationKind<P>; payload: P; audience: Audience; eventId: string }) => /* Effect<PublishReceipt, never, Kernel> */
```

`defineNotificationKind` is a typed declaration; its kind/version names a payload `Schema.Codec`. For an in-process
writer, `notify` validates/encodes payload through that codec and constructs one serializable bounded envelope (no
function, `Schema.Unknown` or secret). Runtime lookup validates kind/version and payload at every external publication
boundary; duplicate IDs with incompatible schema/owner fail registration. A kind's render and actions run in the writer
or its explicitly registered trusted adapter, never imported from a writer by the center. Typed `action(op, input, …)`
accepts a query or mutation `OperationDef` as appropriate; compile-time input checking is not runtime authorization.
The decoded, enumerated action descriptor uses allowlisted field definitions; no caller-controlled object spreading.
Opaque bounded JSON is retained only when necessary and redacted from logs/push; row previews remain readable if the
producer unloads. Schema versioning/upcasters and unknown-kind fallback are mandatory for third-party replacements.

**Actual registration/no-adapter path (kernel evidence):** `defineOperation` only defines a value; it does not register
or implement it (`packages/kernel/src/operation.ts:7-31`). `kernel.operation(id)` fails if unregistered; a registered
operation without an applicable `impl` yields `MissingImpl` (`packages/kernel/src/plan.ts:138-156`). A contribution to
an unregistered op fails generation validation (`kernel.ts:121-138`). Therefore an adapter that implements
`notify.publish` registers the **same imported operation object** in its `operations`, plus its impl; a separate
always-loaded lightweight contract registration plugin may register the same object and a default no-op impl if
multiple simultaneous observers are selected (proof required). The preferred first implementation does **not** require
such a plugin: `notify` first does `Effect.option(kernel.operation(notifyPublish.id))`; `None` immediately returns
`{ _tag: 'NoAdapter' }` without render, storage, network or log, like `runtime-contracts/src/config-resolve.ts:52-56`.
If registered, `notify` validates and calls the op. `kernel.operation` inspects the current generation whereas a
nested invoke can inherit `CurrentPin` (`packages/kernel/src/kernel.ts:595-604,700-701`); the implementation must
provide a generation-consistent lookup+invoke, or catch `UnknownOperation`/`PlanDrift` and report a non-accepted
result, never fabricate acceptance. Hot-reload and pinned-run tests cover both directions of the race. It catches/logs
adapter failures with bounded metadata and returns `{ _tag: 'Failed' }`; it returns `{ _tag: 'Accepted' }` only after the selected impl completes its stated
acceptance, never a delivery/read guarantee. `NoAdapter` is a cheap no-op, not an actual registered op's success;
use the helper, not a direct call, where optional. Two incompatible competing impls fail generation validation; a
third-party center replaces the center impl by documented `overrides`/strength, and only one authoritative center
is enabled per deployment. Simultaneous fan-out uses the neutral **delivery operation** below, not competing impls.

**Lifecycle, dedupe and replay:** `eventId` is stable for retries of one source occurrence and scoped by producer
identity/kind; `(producer, kind, eventId)` is idempotency, while `(recipient, kind, dedupeKey)` groups successive
occurrences into one row. `producer`/kind owner is authenticated by trusted in-process registration, not trusted
from event data; `sourceRevision` is mandatory for reconciled/mutable kinds and monotonic per source key. Immutable
kinds may omit it. The center derives fingerprints from canonical validated public headline/detail, not a producer's
untrusted supplied hash. Missing dedupe key means one row per distinct eventId. Equal eventId replay is a no-op;
a new eventId with unchanged fingerprint is a no-op for alerting (optional occurrence counter); changed details update
without reopening archive; material headline/action/subject/severity change may reopen archive and lift
until-change snooze, but a timed snooze holds. A genuinely new source occurrence may reopen a resolved row; a stale
out-of-order retry must not, using source revision/occurrence plus reconciliation. Resolve/reconcile use neutral
operations and stable keys, not `inbox.*`; old rows remain renderable if the kind plugin unloads.

**Source durability:** best-effort publish/observe is not a transactional outbox: process exit can lose it. Critical
approvals/access requests retain authoritative source state and expose bounded, idempotent reconciliation after
restart/adapter load, with a producer watermark/monotonic revision to reject stale arrivals. Reconciliation reads only
items the adapter is authorized to project; paging, ownership, cancellation and repeated/late updates have tests.
For writers needing atomic source-state-to-notification guarantees, explicitly add a same-store transactional outbox
or use the existing durable workflow; do not claim atomicity across unrelated stores. Noncritical events can be lost
when no adapter is installed; there is no hidden mandatory database or queue. Observer taps are detached
(`packages/kernel/src/plan.ts:279-291`), and the events-bus is bounded/lossy: neither may be used as evidence of a
durable accepted row. Receipt semantics, exactly-once limits and failure cases are documented for plugin authors.

### 2.2 Adapter operations and ownership

| Op | Owner / exposure | Notes |
| --- | --- | --- |
| `notify.publish`, `notify.resolve`, `notify.reconcile` | neutral contract; Internal, implemented by selected adapter | `notify.publish` accepts one validated event; `notify.resolve/reconcile` signal source state without referring to inbox. Third-party adapter can replace center without changing producers. |
| `notify.route` | neutral routing/policy contract; optional routing adapter, Internal | Returns authorized recipients and effective per-person channels/preferences. Default narrow adapter supports explicit participant and caller; owner/team/thread require configured resolvers. No resolvers → report unsupported, never broadcast or silently choose `local`. |
| `notify.deliver` | neutral channel contract; optional delivery coordinator, Internal | Independent channel adapters consume a per-recipient authorized projection `{eventId, recipient, channelId, safe content, groupKey, expiresAt, deliveryKey}`. Coordinator registers op with one no-op default impl and independent `observe` taps; ordering is not assumed. Observers are best effort; durable delivery uses §2.4 outbox instead. Routing may run without any inbox implementation. |
| `notify.kinds` / `notify.channels` | neutral discovery contracts; Internal / read exposure as appropriate | Kinds and adapter capability metadata contributed once; unknown/unloaded kinds keep stored presentation. No unique owner or channel list hardcoded into kernel. |
| `inbox.list` | center adapter, Tool + CLI `notre inbox` | `{ view: 'needs-you'|'all'|'unread'|'snoozed'|'archived', kind?, severity?, subject?, thread?, group?: boolean, cursor?, limit }` → items (+ groups). `status` kept as alias. |
| `inbox.watch` / `inbox.counts` / `inbox.get` | center, Internal subscription / Tool queries | Snapshot and invalidations; caller's own items only; counts distinguish unread from unseen. |
| `inbox.markSeen` / `markRead` / `markUnread` / `markAllRead` | center, Tool + CLI | Opening panel may mark seen; it must not imply read or source acknowledgment. |
| `inbox.archive` / `inbox.unarchive` / `inbox.snooze` | center, Tool + CLI | Single or selected IDs; snooze time or until-change. Explicit `--all` for bulk. |
| `inbox.act` | center, Tool + CLI | `notre inbox act <id> <action>`; §2.3. |
| `inbox.mute` / `unmute` | policy adapter, Tool | Mute kind/subject for caller: still record inbox row, suppress interruptions; preserve read/unread independently. |
| `notifications.preferences` / `notifications.setPreference` | policy adapter, Tool + settings | Per-person/device; §2.4. |
| `notifications.prune` | center, `@admin` Tool | `{ confirm: true }`; §2.6. |
| `notifications.send` / `notifications.terminal` | legacy compatibility adapter, existing exposure | Keep original IDs, input/output/errors for existing users. Issue one logical neutral event per call (stable eventId for retries); `send` still returns the stored `AttentionItem` when center is enabled; absent center preserves previous unavailable behavior, not fabricated success. Remove only via an explicitly versioned migration. |

### 2.3 Actions: typed, re-authorized when run

`inbox.act { id, action, fields? }`:
1. Load the row **for the calling participant** (another participant's id → `InboxItemNotFound`, same text as unknown).
2. Row resolved/expired → `NotificationClosed { resolution, hint }` (no op runs).
3. `CallerGrant` (`packages/kernel/src/invocation.ts`) present and missing `action.operation` → `ActionNotAllowed`
   with the same text as an unexposed op (nested invokes do **not** re-check the transport exposure; we must).
4. Validate the event's registered producer/kind/action allowlist; look up the **current** target operation and its
   actual `query` or `mutation` kind. Accept only declared editable field names, validate each value and build a fresh
   enumerated input; reject extra keys, reserved keys (`__proto__`, `constructor`, `prototype`) and overrides of fixed
   resource/identity/approval/confirmation fields. Decode the complete input against the target operation Schema.
5. Under the acting participant's **current** `CurrentInvocation` and `CallerGrant`, invoke the target operation with
   current-generation guards and object-level checks. The kernel normally inherits `CurrentPin`; action dispatch must
   explicitly clear that pin at the trusted boundary, or document/test a kernel-supported current-generation dispatch;
   if that cannot be done safely, fail closed rather than use pinned target behavior. Reject stale or substituted action
   descriptors, missing target/plugin, unauthorized owner actions, expired requests and caller grants lacking target.
   Confirmation must be explicit (`confirm: true` when descriptor requires it), not merely displayed by UI. `open`
   uses a typed read/open operation or a safe same-origin app route, never executes arbitrary URLs or shell commands.
6. On success apply only the action's declared outcome: `archive` affects that recipient; `keep` changes no state;
   `resolve` requires the authorized source-owner resolution event. Do not blindly resolve others from a mere UI click.
   Source operations remain authoritative when completed elsewhere. Failure preserves row and returns a recovery hint.
   One bounded span `notification act` (`kind`, `action`, `operation`, outcome; no payload). Race of approve vs deny is
   settled atomically by target operation; repeated clicks are idempotent or receive the target's already-resolved error.

### 2.4 Delivery channels and preferences

1. **Channels are adapters, not inbox subplugins.** Desktop, web push, terminal, TUI and mobile consume the neutral
   `notify.deliver` envelope; a selected routing adapter can dispatch without the center. The center is the in-app
   history adapter and can invoke the same delivery seam after its commit; if replaced, the replacement/router must
   expose that same seam. Only one dispatcher is authoritative for a given `(recipient,eventId,channel)`; no
   simultaneous raw-event and center delivery for that tuple. A third-party adapter receives the same schema; it
   imports neither inbox nor another channel. Existing desktop code is migrated; Web Push exists on the original
   snapshot, not target `@`; port/rebase only after inspecting actual integration base.
2. `notify.route` resolves audience and permissions **before** dispatch, to concrete stable principal references
   including installation identity; recheck source visibility and membership at delivery, read and action time. No
   Owner/Team/Thread resolver → typed unsupported result and health warning, never guessed owner/broadcast. Audiences
   are selectors, not authorization grants; bound fan-out, use cursor paging, filter non-humans and exclude author
   where specified. A later membership revocation blocks list/watch and cancels pending delivery.
3. Per recipient × kind × channel effective settings: most specific exact kind overrides namespace wildcard, which
   overrides global; then installation category rules (if present on integration base), then kind defaults. Device
   overrides are separately scoped and explicit. User can always disable an external channel; quiet-hours
   breakthrough (`blocking` by default) is a configurable **app** policy, never a bypass of OS Focus/permissions.
   Store durable preference rows through pluggable `effect/sql`; sync invalidations via events-bus + authoritative
   snapshot. A muted subject still has an unread row, unless user explicitly marks it read.
4. Quiet hours use IANA zone from participant preference (`DateTime.zoneMakeNamed`), selected weekdays and overnight
   intervals; define DST repeated/nonexistent wall-times in tests. No implicit browser timezone or guessed user locale.
   Unsupported OS/browser permission means channel unavailable; never ask permission on startup. Web subscription
   endpoint/keys are secret, protected against CSRF/SSRF, and never sent to other participants, logs or previews.
5. Optional `push.delaySeconds` (inspired by Novu, not an asserted Linear feature), default 0. For nonzero delay use a
   **durable pending-delivery record**, not an ephemeral fiber: atomically persist per-recipient/channel key, due time,
   lifecycle `queued/running/succeeded/failed/cancelled`, bounded attempts, claim lease, backoff, timeout and expiry.
   Restart/DO alarm reclaims expired claims; when due recheck read/resolved/expiry, mute, quiet hours, identity and
   permission. Read cancels queued deliveries; if read races a sent request, at-least-once delivery may still occur.
   Retrying HTTP after unknown outcome can duplicate a push; stable deliveryKey and provider replacement tags mitigate,
   not guarantee exactly once. Ack means provider accepted, not device displayed/read. When an adapter is absent,
   no pending job is created; inspect failed deliveries without leaking endpoint or content. Ordinary immediate delivery
   can stay best effort; critical source reconciliation remains independent of channel delivery.
6. Optional digests (Novu/Knock) are deferred until needed; reserve a per-recipient/group window and keep source rows
   independently. If implemented, use durable windows, bounded aggregation, cancellation and restart/replay tests.
   Email/Slack/ntfy/Gotify remain optional integrations, not dependencies of the core.

### 2.5 Surfaces

1. **Web:** bell in a new shell slot `shell.header.end` (apps/web edit, flag) with `blocking` count (red) and unread
   count; opens a panel (use the web UI architecture of the actual integration base): tabs Needs you / All / Snoozed /
   Archived, shareable route filters where this is the primary inbox, rows grouped by `groupKey`, inline actions and
   accessible confirmation. Phone (≤ 600 px): full-screen sheet, 44 px targets. Independent embedded panel instances
   own their presentation filters; a dedicated URL represents only the addressed instance. Opening the panel marks
   seen, not read. Thread-row badges continue to use an authorized inbox subscription. If the center is replaced,
   another UI adapter may implement the same exposed operations.
2. **TUI:** `/inbox` (and `ctrl+t`) lists with group headers; keys `enter` open subject, `a` action menu (numbers),
   `r` read/unread, `s` snooze (1h / tomorrow / until change), `e` archive, `f` cycle view. Status-bar badge stays.
3. **CLI:** all generated from exposures (`harness-exposures.ts`): `notre inbox [--view needs-you|all|snoozed|archived] [--kind]`,
   `notre inbox act <id> <action>`, `notre inbox read|unread|archive|snooze <id…>`, `notre inbox mute --kind`,
   `notre inbox prefs`. Delete the hand-written `apps/cli/src/commands/inbox.ts` once parity holds; keep
   `inbox-lines.ts` as the row renderer.
4. **MCP / agent tools:** the same exposures. `inbox.act` description: "Runs only when the user asked."

### 2.6 State and retention

1. Center-owned state per participant: `seenAt`, read/unread, archive, snoozed-until/time or until-change, plus
   producer-owned resolved/expiry. Differentiate user archiving from source resolving. SQL is authoritative; bus topic
   is only an invalidation. Subscribe before transactional snapshot; on lag/reconnect resnapshot. Counts and list
   evaluate `snoozedUntil <= now` even after restart, then host-driven scheduler/DO alarm publishes wake invalidation.
   Do not rely on an always-live `Schedule` fiber on serverless hosts; define startup/alarm recovery and test both.
2. **PREFERRED retention, pending §8:** read info 7 d, closed/expired 30 d, other closed 180 d, soft cap 2,000 per
   participant. Expiry alone never deletes an active item early. Never silently prune any unresolved actionable item,
   including open `blocking`, at age or cap; when protected items exceed cap, allow overflow, report health and give a
   recovery path. Prune oldest eligible closed first; configurable policy and explicit confirmed selected-item clear.
   Daily host-scheduled prune plus startup catch-up uses pluggable scheduler/storage; `notifications.prune` requires
   `confirm:true`. Tests cover cap-only-protected rows, unread info, clock boundaries, and startup recovery.
3. At action/delivery/read, enforce `expiresAt` even if scheduled sweep has not run. Sweep projects expiration once
   into `resolvedAt`/`resolution:'expired'`, cancels pending delivery, publishes invalidation; source remains authority.
4. Unknown/disabled kind or receiver remains viewable as safe stored text, without executing actions. Opt-in third-party
   center owns its own storage; neither producers nor delivery channels require `inbox_items`.

### 2.7 Kinds and writer migration (§3 chunk W*)

| Kind | Writer (file) | Severity | Audience | Actions | Dedupe / group |
| --- | --- | --- | --- | --- | --- |
| `runs.approval` | inbox `syncRun` → moves to runs (`plugins/runs`) or its optional event adapter | blocking | authorized Caller + thread creator | approve/reject (`runs.approve/reject`), open | runId / thread; reconcile pending on startup |
| `runs.failed`, `runs.finished` | same | failed / info | same / creator if not watching | retry, open | runId |
| `threads.mention` | inbox `observeMessage` | blocking | mentioned | reply (open), open | messageId / thread |
| `web.access-request` | web-app (x-web-ask-access) | blocking | Owner | compare the two-word match code, then one-click Approve or Deny; the source operation rechecks the request (DECIDED, user feedback 2026-11-27) | owner-facing id; expiresAt = request TTL |
| `invites.joined` | invites | ready | invite creator | open thread, revoke | invite:participant |
| `team.comment`, `team.steer` | team (`team.comment`, steering) | ready / blocking | Thread − author | reply, open | commentId / thread |
| `portals.expiring` | portals | ready | portal owner | extend, revoke | portalId; expiresAt = portal expiry |
| `health.finding` | observability health | failed | Owner | dismiss (`health.dismiss`), open | health key (fixes stacking) |
| `doctor.finding` | runtime doctor | failed/ready | Owner | run fix command (op), open | check id |
| `budgets.threshold`, `budgets.exceeded` | budgets | ready / failed | existing recipient rule → Audience | raise limit, pause runs | budget:key:window |
| `accounts.quota-reset` | ai-accounts | info | account owner | switch account / resume queued | account:window |
| `process.osc` | processes, shell, agent-runtimes, web demo: migrate to neutral kind; legacy `notifications.terminal` bridge remains for old callers | info | Caller | open process | eventId / source |
| `goals.stopped`, `reviews.requested`, `questions.asked`, `queue.landed`, `server-clients.new`, `mail.received` | goals, reviews, questions, integration-queue, server-clients, agent-mail | per writer | existing recipient after authorization | answer (choices → `questions.answer`), open, approve review | their ids |

Every row above is a proposed independently versioned neutral kind. Writers import only `@notrecode/runtime-contracts`
for publishing; their business-owned types/operations remain in their own packages. Discover the actual operation IDs
and authorizations before offering actions (e.g. portal close vs revoke); do not invent runnable `doctor.fix` or quota
operations. Events for not-yet-built producers require their own trigger and restart-safe scheduling. Agent-mail also
uses inbox read APIs for other behavior: decouple its **notification publication** separately; do not silently remove
existing read-state semantics.

## 3. Chunks — first 5 with disjoint files

A lands first and freezes neutral contracts/test fixtures. B–E may then be built in parallel **against A**, with no
shared files; each is independently unit-testable. B uses the stable neutral route contract, not D's implementation;
C initially tests against an independent test implementation of the frozen A contract. B's `storage-contract.ts` and
C's integration are aligned after B lands by Z; no C implementation depends on an unlanded B file.
D exposes its contribution for composition, without editing E; E exposes resolvers, without editing D. **Integrator**
adds composition/package wiring in a later serialized chunk Z, avoiding hidden overlap or lockfile races. If `notify`
work landed on another line, merge/reconcile that work before edits; do not silently assume any file exists.

| Chunk | After | Exclusive files |
| --- | --- | --- |
| A neutral contract | — | NEW `packages/runtime-contracts/src/notifications.ts`, `packages/runtime-contracts/test/notifications.test.ts`, `packages/runtime-contracts/test/notification-types.test.ts`; EDIT `packages/runtime-contracts/package.json`, `packages/runtime-contracts/README.md` |
| B center adapter | A | EDIT `plugins/inbox/src/{contracts.ts,store.ts,plugin.ts,index.ts}`, `plugins/inbox/test/inbox.test.ts`; NEW `plugins/inbox/src/center/{model.ts,storage-contract.ts}`, `plugins/inbox/test/{center-state.test.ts,center-system.test.ts}` |
| C action adapter | A; integrate after B | NEW `plugins/inbox/src/center/{actions-contracts.ts,actions.ts}`, `plugins/inbox/test/actions.test.ts`; no edits to B's files |
| D routing, prefs, quiet hours | A | NEW `plugins/notification-routing/{package.json,README.md,src/contracts.ts,src/plugin.ts,src/preferences-store.ts,src/quiet-hours.ts,test/routing.test.ts,test/quiet-hours.test.ts}`; no inbox import, no channel implementation |
| E audience resolvers | A; team feature landing for team part | NEW `plugins/members/src/notification-audience.ts`, `plugins/members/test/notification-audience.test.ts`; EDIT `plugins/members/src/plugin.ts`; when `plugins/team` lands, NEW `plugins/team/src/notification-audience.ts`, `plugins/team/test/notification-audience.test.ts`, EDIT `plugins/team/src/plugin.ts`. No fallback owner guess. Z composes missing resolvers as unsupported until then. |

**A tests:** `pnpm exec vitest run packages/runtime-contracts/test/notifications.test.ts` on bare kernel: no adapter →
`NoAdapter`, no rendering/side effect; registered op with no impl → `MissingImpl` diagnostic rather than false success;
selected impl gets valid event; bad payload fails boundary; incompatible duplicate kind rejected; replacement adapter
receives event with inbox plugin absent. A typecheck fixture proves invalid `action(op,input)` and wrong kind payload
fail compilation. Multiple-channel composition tests registered neutral op with no-op impl + observers and separate
replacement center; independent channel works with center disabled. Only helper costs one operation lookup when absent.

**B tests:** real SQLite, two recipients with independent seen/read/archive/snooze; equal eventId twice → one row and
one delivery, new eventId same fingerprint → no extra alert; changed detail preserves archive, material change reopens,
timed snooze holds, until-change lifts. Resolve by source affects relevant recipients; stale revision/replay cannot
reopen it; explicit newer occurrence can. Reconcile restart + paginated source, offline/resume, bus lag/resnapshot,
no duplicate row or cross-recipient leakage. Legacy `send` and `terminal` schemas and outputs remain compatible.
Migration rebuilds legacy `inbox_items` in one SQLite transaction, preserves IDs/read state/sequence and maps kinds;
unique `(recipient installation/id, producer, kind, dedupeKey)` with nullable dedupe handled deliberately, plus eventId
idempotency index, group/expiry/snooze indexes. Test actual target migration IDs; `003` is not guaranteed free.
Failure after source commit but before projection: startup reconciliation recovers ask, with test; not claimed atomic.

**C tests:** allowed approve/deny reaches target as actor; missing target, ungranted `CallerGrant`, nonrecipient,
revoked thread grant, stale/expired row and unknown action are rejected. Editable fields cannot override fixed inputs,
prototype keys, target resource, confirmation or actor. Malformed target Schema, cross-tenant IDs, duplicate clicks,
approve-vs-deny race and source-side resolution converge. `open` cannot execute a URL/command. Changed authorization
between display and click is honored. C never mutates B-owned files or trusts row-supplied arbitrary operations.

**D tests:** explicit recipient/caller works without inbox; namespace/exact/channel/device precedence, mute, quiet
hours over midnight/DST (`TestClock`), opt-out/breakthrough, permission denied, no recipient resolver, disabled
adapter; legacy category mapping only if actual base has it; re-reading preference snapshot recovers dropped events.
No external channel or global database is required for the neutral no-adapter path.

**E tests:** configured owner resolves only authorized current owners; absent resolver/identity → unsupported (not
`local`); thread share changes exclude revoked members, same participant ID on another installation is distinct;
source visibility checked at send/read time; bounded/paged high-cardinality fan-out. Team membership/role tests run
after the team feature lands, not against a fabricated target `@` implementation.

### Integration and later chunks (not parallel when paths overlap)

| Chunk | After | Exclusive integration files and output |
| --- | --- | --- |
| Z composition + substitution | B,C,D,E | `packages/runtime/src/builtins.ts`, `packages/runtime/package.json`, `plugins/inbox/package.json`, `plugins/{members,team}/package.json`, `pnpm-lock.yaml` (single integrator), runtime tests; wire inbox, router and selected channels via their public plugin APIs. Integration test replaces center with a small independent plugin; writers unchanged; separate delivery-only setup with inbox absent and two channels. Verify kernel generation behavior and HMR. |
| F exposures | Z | `plugins/mcp/src/harness-exposures.ts`, `apps/cli/src/{commands/inbox.ts,registry.ts,inbox-lines.ts}`, CLI tests/artifact; keep legacy CLI until generated parity and exact aliases verified; MCP + palette parity. |
| G web center | F | `apps/web/src/web/views/notifications/{bell,panel,row,filters}.ts` (new), `apps/web/src/web/plugin-ui.ts`, system test/artifacts; 390px, accessibility, two independent instances and stale-session tests. |
| H TUI center | F | `apps/tui/src/app/{commands,update,view,slash,model}.ts` + tests; keyboard actions, unavailable center graceful behavior. |
| I independent channel adapters | Z; serialize with any existing notify branch | Existing/new `plugins/inbox/src/desktop-notifications.ts` migration to `plugins/notification-desktop/**`, web-push adapter `plugins/notification-web-push/**` or reconcile landed `plugins/inbox/src/web-push/**`, NEW `plugins/notification-terminal/**`, `apps/cli/src/repl-loop.ts`, SW and channel tests. Never require inbox; router supplies allowed per-recipient projection. Deliver-only test without center. Account/device binding, tap-to-thread, focus behavior; durable delay/outbox per §2.4. |
| J retention and scheduler | Z | NEW `plugins/inbox/src/center/retention.ts`, tests, platform scheduling/DO-alarm files as identified; serialize edits to `builtins.ts`/config registry after Z. Hostless restart + protected-overflow proof. |
| W1 runs + mentions | Z | `plugins/runs/src/**`, `plugins/threads/src/**`, tests; then serialized edit to `plugins/inbox/src/plugin.ts` removes old observers **only after** equivalent neutral events/reconciliation are live. |
| W2 health + doctor | Z | `plugins/health/src/health-plugin.ts`, `plugins/doctor/src/plugin.ts`, tests; authoritatively discover available doctor operations. |
| W3 budgets + quota | Z | `plugins/budgets/src/engine.ts`, `plugins/ai-accounts/src/**`, tests; explicit scheduled-reset owner, no invented API. |
| W4 access requests | Z + x-web-ask-access landed | `plugins/web-app/src/**`, tests; preserve match-code ceremony and request TTL, reconcile pending, no duplicate legacy event. |
| W5 invites + team + portals | Z; after E | `plugins/invites/src/**`, `plugins/team/src/**`, `plugins/portals/src/**`, tests; verify actual event triggers and target operations. |
| W6 remaining writers | Z | `plugins/goals/src/plugin.ts`, `plugins/reviews/src/reviews-plugin.ts`, `plugins/agent-loop/src/questions.ts`, `plugins/integration-queue/src/plugin.ts`, `plugins/server-clients/src/plugin.ts`, `plugins/agent-mail/src/plugin.ts` + tests; questions table remains source of truth. |
| W7 OSC + hooks | Z; I for terminal | `plugins/processes/src/attention.ts`, `plugins/tools-core/src/shell.ts`, `plugins/agent-runtimes/src/turn.ts`, `apps/web/src/server/demo-tool.ts` + tests; migrate all to neutral `process.osc`; legacy bridge retained. Claude hook bridge is optional. |

Each writer chunk owns its own `package.json` dependency updates; one integrator updates shared lockfile after all
manifests. Each writer removes only its own `@notrecode/inbox` **notification-publication** dependency; preserve other
imports until independently migrated. Gate removal of legacy observers with old/new duplicate-event tests. Idempotency
keys ensure replay never duplicates transition or notification. Every chunk has focused failing-first tests, caller
absence, denial and malformed-boundary tests; no mocks, use real implementations/queue probes.

## 4. Do not touch / integration coordination

1. `plugins/web-app/**` until x-web-ask-access lands (W4). `notify.md` work may overlap desktop, web push and config:
   lead coordinates with its owner and records which landed base provides those paths before I/Z.
2. No shared `builtins.ts`, manifests, lockfile, generated docs or SDK changes in parallel chunks B–E; Z owns wiring,
   then lead regenerates from source once. G/I only touch their designated web files and report shell layout change.
3. No producer-side import of `@notrecode/inbox` for notification publishing, no producer imports in neutral contract,
   and no new node/filesystem/process requirement in the neutral core, router or center.

## 5. Done criteria (lead, per wave; unrun in this planning pass)

1. A: `pnpm exec vitest run packages/runtime-contracts/test/notifications.test.ts` and type fixtures prove optional
   no-op, valid/invalid boundary, replacement, independent channels and documented MissingImpl behavior.
2. B–E/Z: `pnpm exec vitest run plugins/inbox plugins/notification-routing plugins/members plugins/team
   packages/runtime/test/builtins.test.ts` → pass, including source reconciliation, read/action isolation, migration,
   lost bus event recovery, no inbox with delivery adapters, direct third-party replacement and duplicate-delivery tests.
3. Every W*: focused actual writer tests with a capture adapter that uses the **neutral** operation, no inbox loaded;
   a dependency/lint-cycle check confirms writers' publication does not depend on inbox. Critical asks recover after
   restart; best-effort-only kinds explicitly document loss. Run a real DO/workerd test for core, router, center and
   host wake/restart, not only Node SQLite; no Web Push/desktop prerequisite.
4. Lead runs `node --run typecheck`, `node --run lint`, `node --run fmt:check`, `node --run lint:cycles`, relevant
   audits and `node --run obvious:check` once on landed work. Record exact baselines/failures separately.
5. G: browser system test + desktop and 390px screenshots; F: CLI session artifact; H/I: TUI and channel acceptance;
   verify separately any unsupported platform/browser. Every adopted prior-art row has a falsifiable check in its chunk.

## 6. Traps

1. Registering a Schema/op value is not implementation; no registered adapter → helper returns `NoAdapter`; registered
   without impl → kernel `MissingImpl`. Tests must exercise real generation validation, including observer-only setup.
2. Kernel observe taps are detached and bus can drop/lag: no durable acceptance, replay or atomicity follows from them.
   SQL snapshot + host alarm/reconcile are required; do not make a per-row sleeping fiber the only wake on a DO.
3. Actions are untrusted descriptors, not capabilities: verify current kind/action registry, caller grant, source
   resource permission, target Schema and allowlisted fields at invocation; no dynamic spreading, shell or raw URLs.
4. `dedupe_key` is globally unique in the current inbox table; migration must preserve state, avoid null collisions,
   scope by installation and participant, and separate event replay from distinct occurrence/update.
5. A quiet/muted external channel must not silently mark the in-app item read. Focus suppression, OS permission,
   seen/read and provider acceptance are distinct. Web push endpoint/keys and action inputs stay out of logs.
6. Preserve `notifications.send` and `notifications.terminal` input **and output/error** behavior during compatibility.
   Avoid double fan-out during legacy/new writer cutover; disable old run/mention observer only after tests pass.
7. Use `Schema.Json` plus kind-specific schema validation at boundary; never trust a merely valid JSON payload as a
   validated typed event. Use bounded concurrency, `Deferred`/queues, `TestClock`; no fixed sleeps or leaked PII.

## 7. Authorization and isolation

1. Inbox list/watch/count/read/archive/snooze return only current participant's authorized items; subject permission and
   membership are rechecked after revocation. Another participant's item produces the same not-found as an unknown ID.
2. Neutral `notify.publish/resolve/reconcile/route/deliver` are internal; only trusted kind owner may publish/resolve
   that kind. A producer cannot target a victim, forge another owner or fabricate an action that upgrades privileges.
   Multi-tenant identity includes installation and subject; safe default is deny/unsupported, not broadcast/local.
3. `inbox.act` is not a privileged proxy: target operation's **current** authorization, exposure grant, approval
   semantics and schema are applied under acting principal; target action not granted means denied without side effect.
4. Preferences are per authenticated participant/device; `notifications.prune` requires admin and `confirm:true`.
   Third-party channels see only their recipient projection; external push body is minimized and redacted.

## 8. Open questions (PREFERRED recommendations, not user decisions)

1. Severity labels: `blocking/failed/ready/info`, or a different app-level scale? OS interruption remains independent.
2. Per-recipient rows (recommended) vs shared event + per-recipient state table? Both preserve caller isolation.
3. Bell: proposed new `shell.header.end` vs existing `statusbar.items`; which fits actual web shell on integration base?
4. Should run/mention event producers live in their domain plugins or independently switchable producer adapters?
5. Email, Slack, ntfy and Gotify are optional future adapters; should any become initial scope? Digest stays deferred.
6. Retention recommendation: 7/30/180 days, 2,000 **soft** cap; unresolved actionable rows never silently evicted.
7. Lifecycle: per architecture rule, use XState v6 for explicit actor/state-machine lifecycles; independent pure helper
   functions are fine for calculations. Verify actual integration-base UI framework and pinned XState before execution.
8. Confirm durable delayed push is wanted now (default delay zero); whether preference scopes include device overrides.
9. Identity mapping for phone/pairing: which authenticated principal owns each subscription, and which explicit
   delegation lets a device receive a human's notifications? Until resolved, never silently merge devices/people.

## Lead decisions

- (user, 2026-11-27) Runs anywhere (golden rule 6): the core of this feature must run on Cloudflare Workers / Durable Objects. No direct filesystem or process dependency. Storage, blobs, delivery and scheduling go through the existing pluggable contracts (effect/sql, the artifact store, the relay), and any CLI or OS integration (Taildrop, desktop notifications, keychains) is an optional adapter plugin, never a requirement of the core.

## Open work from the December 7 list

- [ ] Mail posted during a server handover keeps the agent it was for (`posted_for`), so on a thread handed to another agent without starting a turn (`threads.handoff` with `run: false`) the queue would start the old agent. Read in `runPosted` of agent-loop `queue.ts`, not seen live; a move that starts a turn is not touched, that turn reads the mail. Wanted: the row follows the thread's agent, with one test. Waits: rare, no known case (mail a3f2ab4e). ^m5d8t2xw
- [ ] Mails that were read still say `queued` in `agent_mail`: 37 to the lead's thread, 24–25 Dec (mail b2461312). Read-only count, 26 Dec: 32 have their posted message, so only the state was not settled; 5 have neither a post nor a queue row (cause unknown). Nothing resends from this state: the message queue and the old-mail rule do not read it. Left: settle a post another server made, and explain the 5. Correct no stored row by hand. ^q5m8s3td
- [ ] The sender of an agent's mail hears it when nothing can run that mail. Today a mail left unread because the thread's model belongs to another program only gets a notice in the receiving thread (^m7t4w9sk, found 25 Dec). Wanted: one message to the sender with the step that helps, with a test. ^n4w8t2cx
- [ ] A test for an ordinary turn that is attached again after a server restart and then hits its account's limit: it should go on by itself like a turn a background task started (^m7t4w9sk repaired both on the same path, only the second is tested). ^x3k7r9hd
- [ ] The new test in `plugins/delegation/test/spent-children.system.test.ts` has its comment twice, on lines 207 and 208, in two wordings ("a third would be…" and "a third turn would be…"). The lead said to take one out in my next change in that plugin instead of amending the landed `d9c7d9a2` (mail 5a1627a0). Starts again with the next change in `plugins/delegation`. ^dcment2x
- [ ] The button on a sign-in notice starts that account's sign-in at once; today it opens Settings › Accounts, where Sign in is pressed once more. Not started: the lead said to record it and not build it now (agent mail fcd2c092). A council seat proposed it; `research/sign-in-end-notice-2026-12-25.md`, round 4, point 3. ^k5d8s3qv
- [ ] PR #153 Group 5 (mail aa525a76, 52be432c) “add a matched phone and desktop pair of a waiting request with the visible decision buttons” and measure uncut text beside an open-first request. The scratch server denied runs.start for fixture.garden without a declared start operation. Resume with an authorized scratch fixture. See fleet runs 80f24b86569c2b40 and 7d94f22257615d64. ^g5v8r3nx
