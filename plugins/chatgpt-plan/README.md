# @notrecode/chatgpt-plan

Runs the built-in agent on a person's own ChatGPT plan, with the sign-in OpenAI offers to open-source programs ("Sign in with
ChatGPT", a preview). Off by default; while off, nothing of it is loaded. The sources and the day they were read are in
[plans/09](../../plans/09-decisions.md).

## Not ready to be switched on yet

The plugin ships switched off. Four things come before anybody turns it on:

1. The kept sign-in survives its secret store: the cases below (`^cgptkep2` in
   [plans/work/runtime-hardening.md](../../plans/work/runtime-hardening.md)).
2. The mark on confidential operations is finished (`^cnfdmrk1`, same file).
3. The visual council scores its screens 8 or more (median).
4. The owner has reviewed the pictures of its screens.

The cases of the first point:

1. A sign-in made while a secret store is locked can be replaced by an older one when that store is unlocked, without a word.
2. When a secret store refuses a renewed sign-in, the next turn can take that for a removal by hand and sign you out.
3. The macOS keychain takes about 4000 characters. Whether a real sign-in fits is not measured.
4. A sign-in kept in a keyring that has gone away since counts as not there.
5. A renewal that kept the same refresh token is withdrawn when the plugin stops and the store refuses it, though the store still holds it.
6. The last write at a stop does not wait for a sign-out in a plugin that was loaded again meanwhile.
7. An older sign-in of the same registration is withdrawn in one place and spared in another, and "not confirmed" stays after a confirmed sign-out.

## What it provides

1. Settings › ChatGPT plan: sign in, see who is signed in, use another account, sign out.
2. A model provider, `chatgpt-plan`. Its models are listed only while somebody is signed in, and never recommended as a start.
3. "Using ChatGPT plan" with **Manage usage** by the composer while its model is one of the plan's. On a phone, in an
   existing thread, it is behind the ⓘ beside the composer's controls.
4. Five operations, `chatgpt-plan.{status,signIn,completeSignIn,cancelSignIn,signOut}`. The last four take the owner themselves:
   an agent and a guest are refused. Only the owner sees the email address.

## The sign-in

NOTREcode opens OpenAI's page and listens on `127.0.0.1` for its answer. The listener exists only while a sign-in waits, for ten
minutes at most, and takes one answer. From another device, paste the address of the page the sign-in ended on.

The sign-in is kept as one secret entry on the server. None of this plugin's operations returns a token, and the plugin writes none
to a log, a span, a page or a worker. The page a sign-in ends on takes its one-time code out of the address bar and the Back list. A
sign-in that arrives after you cancelled, or that cannot be kept, is withdrawn at OpenAI again, also when the plugin stops first; only
one whose answer never reaches NOTREcode cannot be. Requests name NOTREcode and its version, never you, a path or a project. Signing
out withdraws it at OpenAI; if OpenAI does not confirm, for this sign-in or for one it replaced, the page tells you to disconnect
NOTREcode in ChatGPT.

When NOTREcode loads its plugins again, the old load and the new one share one state, so a sign-in is renewed once and a sign-out ends
what the old load still holds. A sign-in that waits for its browser ends then, and the page says so: start it again. Two NOTREcode
processes on one home read the kept sign-in again before they write a renewed one, so a sign-out in one is not undone by the other. Two
writes within the same few milliseconds can still cross.

### When the secret store cannot be read or written

1. A locked store is unknown, not empty. A turn stops and asks you to unlock it; nothing is cleared or withdrawn because of it.
   You can still start a sign-in. A sign-out then ends what NOTREcode holds and says it is not complete: unlock the store and run it again.
2. A renewed sign-in the store refuses stays in memory, and the next turn stores it. If the plugin stops first, it tries to
   store it once more, and withdraws it when that fails.
3. An entry you removed by hand counts as signed out.
4. When another NOTREcode process has kept another sign-in of the same registration, the one that lost is not withdrawn, because that
   may end the other one too. The page then says that a withdrawal is not confirmed.
5. Replacing a secret clears only the stores that are readable at that moment. An older sign-in in a store you unlock later can
   come back in front of the newer one: sign out and in again.

## Who may spend the plan

A turn runs on the plan only where a person chose the model:

1. in that thread, or in its composer before the first message;
2. or as their own "Use for new threads" default, in a thread that same person starts.

Everything that then runs in that thread uses the plan, also a message an agent sends there or an automation set up for it. To stop
that, choose another model in the thread.

A model the composer opened on by itself is no choice, and neither is one an agent or an automation sets. A thread somebody else
started, a delegated thread included, and a call outside any thread are refused. A thread started from a backlog item
asks you to choose the model once in the thread. A choice made before this plugin was turned on has to be made again.

## At a limit

The turn stops, says why and links to your usage page, for the plan's limit as for any other "too many requests" answer. It is not
tried again and moves to no other account or model. Another failure, such as a missing sign-in or an outage at OpenAI, may move on to
a model you set as a fallback.

## What is not there

1. Several ChatGPT accounts at once.
2. Cloudflare Workers: the sign-in is refused there until OpenAI says it is allowed.
3. The model's reasoning between two tool calls is not sent back, so a long turn may think again about the same thing.
4. An environment variable named `NOTRECODE_SECRET_CHATGPT_PLAN_SESSION` takes the place of the kept sign-in, as for every secret.

## Tests

`test/oauth.test.ts`, `test/sign-in.test.ts` and `test/attempts.test.ts` cover the sign-in, `test/callback-page.system.test.ts` what a
real browser keeps of its last page, `test/tokens.test.ts` and `test/vault.test.ts` how it is kept, renewed and withdrawn, `test/provider.test.ts` a turn and its limits, `test/plugin.test.ts` who may use it, and
`test/settings-ui.effect.test.ts` the screen. All of them run against a stand-in. No test signs in at OpenAI, so a turn on a real
plan is unproven.
