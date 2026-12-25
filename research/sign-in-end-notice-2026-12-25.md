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
not reached in three rounds.

| Round | Opus | Gemini | What changed after it                                                                                      |
| ----- | ---- | ------ | ---------------------------------------------------------------------------------------------------------- |
| 1     | 6    | 6      | The card offers Sign in while the sign-in still works; shorter titles that open with the step              |
| 2     | 6    | 6      | The body opens with the date, the button says Sign in, the card's dot turns amber, a stopped account first |
| 3     | 7    | 6      | "Ends by" became "Sign-in ends by"; no seat has scored that change                                         |

In round 3 both seats said: not cluttered, not misleading, still unclear to a first-time user. What they name next belongs to
the row every notice shares (a grey dot for an icon, the label "Notification", no colour for urgency, no button in the bell):
plan item `^n6c3r8wv`.
