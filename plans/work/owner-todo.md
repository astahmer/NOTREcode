# Owner to-do: steps that need the owner

Things the agents cannot finish alone (an account, a dashboard click, a spending decision, a restart). Each item says
where it comes from, the exact steps, and what it unblocks. Remove an item once it is done.

## Open

### 1. Discord bot: first real server (from the chat-bots plugin, [chat-bots.md](chat-bots.md))

1. Create two Discord test accounts: one to link to the owner's notrecode identity, one left unlinked to exercise the
   approval queue for guests.
2. Create a Discord application and bot in the Discord developer portal; store its token and public key as
   `secret:DISCORD_BOT_TOKEN` and `secret:DISCORD_PUBLIC_KEY` with `notre secrets set` (never in a file or a message).
3. Decide which machine runs `notre serve` for the bot and give it a public HTTPS address Discord can call for
   interactions (a Tailscale Funnel on a fleet host, or a Cloudflare Worker / Durable Object deployment, which suits a
   resident bot).
4. Say yes or no to spending tokens on bot replies, and the daily ceiling (the plugin is off by default and caps spend).
5. Invite the bot to a test server and run the live proof the Discord adapter order describes.

Unblocks: the Discord adapter's live test, and the Slack/WhatsApp/Telegram adapters after it.

### 2. CircleCI: confirm the first run and its cost ([ci-providers.md](ci-providers.md))

1. After the next push to `main`, open the CircleCI project's Pipelines page: a pipeline of the `build-and-test`
   trigger should show jobs running from `.circleci/github-actions-ci.yml`.
2. Read Plan → Plan Usage and report the credits one full run used, so the lane picker's estimate uses real numbers.
3. Optional, for automatic lane fallback: add the secrets `tooling/ci-provider/explain.ts --explain` lists as unknown.

### 3. DSH: restart to pick up the dshfiles fixes

The auto-settle, expired-question and notification fixes are on dshfiles `main`; the running DSH keeps the old
behaviour until a checkout sync and a restart, which only the owner does.

### 4. CachyOS: apply the Baloo change

`home-manager switch` on the CachyOS box applies the nixfiles commit that keeps Baloo file indexing off (already
disabled and purged by hand).
