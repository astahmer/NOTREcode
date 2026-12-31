# @notrecode/codex-resets

Reads the unofficial Codex reset tracker at https://codex-resets.com/ and shows its announcements beside the weekly quota
of your Codex accounts. Off by default. The request carries no account detail: it asks for one public status page.

An announcement is what the tracker says, not a promise from the provider. Whether your plan is covered stays unknown
until the account itself reports a drop in usage, and the text of an announcement is untrusted.

## What it provides

1. `codexResets.status`: the last known announcement, the latest reset, the current forecast and each Codex account's
   stored weekly quota, with the age of the reading and whether it is stale.
2. The trigger source `codex-resets.changed`: runs when a reset is announced, moved or its time has passed. A passed time does
   not confirm a refill.
3. The announcement the `ai-accounts` plugin draws on a Codex account, and that its account maximum reads.
4. `codexResets.available`: the saved resets of one local Codex account, the one that expires first on top.
5. `codexResets.automatic`: switches the use of saved resets by itself on or off for one account. Only a person can.
6. `codexResets.saved`: an agent asks for one saved reset or reads what became of it; a person uses one or cancels the request.

## Using what is left before a reset

A Codex account with "Use fully before an announced reset" enabled may go past its own maximum in the last hours before
an announced regular reset. Forecasts and banked credits never count. The maximum is back when the announcement is
withdrawn or expires, or after two missed reads.

## Saved resets

Codex can give an account resets to keep and use later. With `savedResets` on, the account's Usage page shows them with one
switch, "Use saved resets automatically", off for every account until a person enables it. NOTREcode then
uses a saved reset in two cases:

1. The week is used up: 100 %, or the account's own weekly maximum if that is lower. It waits while a free reset is
   announced, while the week refills within 12 hours, and while the usage or the announcements are unknown.
2. The reset is about to expire: 5 minutes before, or 10 or 15, whatever the usage is. A reset without a known date is never
   used for this reason.

Every minute NOTREcode checks what it already holds: the list of saved resets with their dates, the stored usage and a recorded
refusal. It starts the official Codex CLI only when one of these says a reset may be due, and otherwise every 30 minutes to
renew the list. It decides on that new reading. After a failed read it waits longer each time, up to 30 minutes, except in the
last minutes before a known expiry.

A person can press "Use one now" at any time. When a free reset is announced, the week refills within 12 hours, or one of
these is unknown, the confirmation says so and the person decides. It is refused when no saved reset is left, the account is
off, or Codex never confirmed an earlier use.

The one that expires first goes first, one per event. After a use for the first reason, no other goes until the usage was seen
below the limit again. A reached maximum then allows as much again in the new week. When Codex gives no clear answer nothing
is tried again and the person is told. Each use sends one notification: which account, why, and how many are left. A used reset
cannot be given back.

## Settings

1. `codex-resets.pollMinutes`: minutes between two requests to the tracker, 30 at least and by default.
2. `codex-resets.windowHours`: how many hours before the announced time an account may use what is left, 12 by default.
3. `codex-resets.savedResets`: shows saved resets and lets a person use them, off by default.

## Tests

`test/reader.test.ts` covers the reading, its cache and a tracker that does not answer; `test/status.test.ts` covers when an
announcement is new, moved or passed, and when it lifts a maximum. `test/rule.test.ts` is the
table of cases for saved resets, `test/saved.test.ts` covers what is stored, sent and never sent twice, `test/sweep.test.ts` when Codex is started, `test/hold.test.ts`
covers the account's maximum after a reset, and `test/session.system.test.ts` the exchange with a stand-in for Codex. No test
reaches a real account.
