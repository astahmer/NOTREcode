---
readme: plugins/notification-routing/README.md
---

Who a notification reaches, and which channel may interrupt them now. One neutral router answers, per recipient and per
channel, `deliver` or `suppress` with the reason; it implements no channel and imports no inbox, so the in-app center, a
push adapter, an OS notifier and a third-party dispatcher all ask the same question and a producer never depends on any of
them. On by default as a built-in: the runtime hands it a composed audience resolver that asks the membership plugin for
Owner, Thread, Participant and Caller audiences and the team plugin for Team audiences, each by operation id.

## Use cases

1. **Silence one project at night**: `notifications.mute` on the subject, then `notifications.setQuietHours` for the
   quiet hours; in-app rows still arrive while the interruptions wait for morning.
2. **Keep the noisy kind in-app only**: `notifications.setPreference` with the kind selector and the in-app channel, so
   every other channel suppresses that kind for the caller and nothing else changes.
3. **Deliver from your own dispatcher**: call `notify.route` with the audience, kind, severity and channels; it answers
   `NoAdapter` when no router is registered and `Failed` when settings could not be read, never a broadcast or a
   guessed owner.
4. **Run without the inbox**: routing composes on its own — a replacement receiver takes the event while the inbox
   built-in stays off.

## Key settings

1. `notification-routing.channels`: the channels this installation dispatches to, `in-app` only
   by default; add an interruption channel to let it reach out.
2. `notification-routing.breakthrough`: the severities that interrupt quiet hours unless the
   person's own setting says otherwise, `blocking` by default.
3. `notification-routing.maxRecipients`: the per-event recipient cap, so a large audience cannot
   fan out without bound; it defaults to 200.
