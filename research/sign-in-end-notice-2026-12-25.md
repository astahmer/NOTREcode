# When should someone hear that a sign-in is about to end?

Recommendation (the lead agreed on 2026-12-25): one notice per account, updated in place; 7 days and 4 days before the known date and
once when it has ended; an account that did no work for 14 days gets the 4-day step and "has ended" only. The text names the
span ("may end from Thursday, at the latest on Sunday"), never a certain date, because the CLI may end a sign-in up to three
days early. An account without a date gets only "has ended".

## References

1. Plaid (https://plaid.com/docs/link/update-mode/, read 2026-12-25): a webhook seven days before consent ends; the message
   goes once the connection is repaired. Adopt both.
2. GitLab (https://docs.gitlab.com/user/profile/personal_access_tokens/, read 2026-12-25): mail 60, 30 and 7 days before.
   Adopt 7; reject 60 and 30, a Claude sign-in lasts about a month.
3. Tailscale (https://tailscale.com/kb/1213/webhooks, read 2026-12-25): one event under one day before, one once expired.
   Adopt "has ended"; reject the last-day step, it lies in our three uncertain days.
4. GitHub (https://github.com/orgs/community/discussions/30251, search extract only): users' copies of the mail show 6 to 7
   days; no documented number found.
5. Let's Encrypt (https://letsencrypt.org/docs/expiration-emails/, read 2026-12-25): the mails have ended. That they came at
   20 and 7 days and never after a renewal is from forum posts.

## Round

Seats: Claude Opus 5.6, Gemini 4 Hydrogen. Draft (4 days, 1 day, ended; every account the same): 6 and 5 of 10.

| Question     | Opus                              | Gemini             |
| ------------ | --------------------------------- | ------------------ |
| When         | 7 and 4 days, ended               | 5 days once, ended |
| How it shows | one per account, updated in place | the same           |
| Unused       | 4 days and ended                  | ended only         |

Both gave their own set 8. Not built: an evening check ("tonight's work may stop around 02:00, renew now"), which both seats
proposed unprompted in the neutral round.

## Council on the pictures

Seats: Claude Opus 5.6, Gemini 4 Hydrogen; desktop and phone pictures next to Linear's inbox (https://linear.app/docs/inbox)
and GitHub's notifications (https://docs.github.com/en/subscriptions-and-notifications). The target was a median of 8. It was
not reached in four rounds.

| Round | Opus | Gemini | What changed after it                                                                                      |
| ----- | ---- | ------ | ---------------------------------------------------------------------------------------------------------- |
| 1     | 6    | 6      | The card offers Sign in while the sign-in still works; shorter titles that open with the step              |
| 2     | 6    | 6      | The body opens with the date, the button says Sign in, the card's dot turns amber, a stopped account first |
| 3     | 7    | 6      | "Ends by" became "Sign-in ends by"; no seat has scored that change                                         |
| 4     | 7    | 7      | None: the last round; the owner chooses from a before and after page                                       |

In round 3 both seats said: not cluttered, not misleading, still unclear to a first-time user. What they name next belongs to
the row every notice shares (a grey dot for an icon, the label "Notification", no colour for urgency, no button in the bell):
plan item `^n6c3r8wv`.

Round 4 scored the shared row with its icon, its word ("Sign-in"), its colour, its age and its button in the bell
(`^n6c3r8wv`). Both seats: not cluttered, not misleading, still unclear. What they name, none of it built:

1. The warning does not say that the account still works, and "ends by … and may end any time now" blurs the date. Opus
   proposes "Claude Home will be signed out by Sun 27 Dec, 18:34", then "It still works, but could stop sooner."
2. "in Settings › Accounts" repeats the button and cuts the signed-out text in the bell.
3. The button opens the accounts, where Sign in has to be pressed once more. Gemini would start the sign-in at once.
4. The notice writes 18:34, the account's card 06:34 PM.

After round 4 the warning took the words of point 1. No seat has scored them. Point 3 is plan item `^k5d8s3qv`.

## Council on the bell's two hover buttons

Mark read and Archive covered the first line of a title in the bell. They now sit on the line of the row's own button, or in
the place of the age when the row has none. One look, on the three `bell-*` pictures: Opus 7, Gemini 7, under the target of 8.
Both seats: no word is covered, not cluttered. What they name, none of it built:

1. The buttons sit bottom right on a row with a button and top right on the others, so their place moves from row to row.
2. A tick and a box without words. They do have the tooltips "Mark read" and "Archive", which a picture does not show.
3. The time stands alone on the second line of a short account name's title.
