# Notification inbox scope: what may ring the owner

Answer: the inbox admits three things, and the bell counts all of them. (a) A finished turn of a thread the person wrote in.
(b) A question or approval waiting on them. (c) A failure that needs a decision: a failed run in a thread they wrote in, or
one they started by hand. Agent-sent mail and an agent's or MCP caller's own runs never ring the person. Reference inboxes
filter by participation, not by who the work was done for.

## Sources

1. GitHub notifications, "Configuring notifications"
   (https://docs.github.com/en/account-and-profile/managing-subscriptions-and-notifications-on-github/setting-up-notifications/configuring-notifications,
   fetched 2026-12-19): "By default, you receive notifications for conversations you participate in." Taking part means
   starting or replying to a thread, being assigned, being asked to review, or being @mentioned. Writing in a thread is the
   participation signal; owning the repository is not.
2. GitHub Actions run notifications reach the person who triggered the run, with a failed-only option (recall; the page
   above only lists "workflow runs updates" as a subscription). That matches (c): a failure reaches whoever acted.
3. GitLab To-Do List (recall): a to-do is created only when someone asks you for something (assigned, mentioned,
   review requested, approval required, build failed on your merge request), and the badge counts open to-dos only.
4. Linear Inbox (recall): issues you created, are assigned to or subscribed to (commenting subscribes you), and
   mentions. Agent activity on an issue you never touched does not reach you.
5. Slack Activity (recall): mentions, replies in threads you posted in, and reactions. A bot's channel posts do not
   ring you unless they mention you.

## Applied

1. `inbox_thread_writers` records every person who sends a message in a thread. Finished and failed turns reach those
   writers, the thread's human creator (threads older than the table), and, for a failure, a person who started the run
   directly. `humanBehind` still routes approvals to the person an agent acts for.
2. `agents.send` to `human:<id>` from a non-human sender keeps the mail record and publishes no inbox notice.
3. Tabs: For you (mentions, notices), Needs action (approvals, failures), Agents (finished turns). The pill counts
   every unread row, because only admitted rows exist.

Council and seat answers: `.tmp/megacook/2026-12-19/notifications/`.
