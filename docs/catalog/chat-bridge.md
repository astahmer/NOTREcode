---
readme: plugins/chat-bridge/README.md
---

The chat bridge mirrors one NOTREcode thread into one Discord thread: the thread's messages are posted there, and what people write there comes back into the thread as a message from the `chat-bridge` bot. A reply from Discord never starts a turn: running the agent, approving and steering stay with the owner, in NOTREcode. Off by default, because when on it holds a resident Discord Gateway connection under the installation's bot token.

## Use cases

1. **Follow a thread from Discord**: `notre chat-bridge bind --thread <id> --remote` opens a public thread in the configured channel; the owner's messages and the agent's answers appear there as they are posted.
2. **Answer from Discord**: a person replies in that Discord thread; the reply lands in the NOTREcode thread as `<name> (Discord): <text>`, and the owner decides whether to run the agent on it.
3. **Prompt from Discord**: as the Discord account that owns the bot (or anyone `chat-bridge.prompters` allows), your message in the thread starts a turn, and a top-level post in the channel opens a new thread and starts one; `/model`, `/effort` and `/profile` there pick what the next turns run on.
4. **Several channels and servers**: `--channel <id> --guild <id>` on `bind` mirrors into any channel the bot can see; `notre chat-bridge move --thread <id> --channel <id> --confirm` moves a mirror and leaves a pointer in the old thread.
5. **Stop mirroring**: `notre chat-bridge unbind --thread <id> --confirm --remote` stops both directions; the Discord thread keeps its history.
6. **On Slack instead**: `notre config set chat-bridge.platform slack` with `chat-bridge.slackChannel` mirrors into Slack threads; Slack posts events to `/chat-bridge/events/slack`, signed with the app's signing secret. Guests there are `bridge:slack:<member id>`.
7. **Check the connection**: `notre chat-bridge status --remote` says whether the bot is connected and, when not, the one repair (store the token, switch on the Message Content intent, invite the bot).

## Key settings

1. `chat-bridge.discordGuild`, `chat-bridge.discordChannel`: the Discord server and the text channel mirrors open in.
2. `chat-bridge.discordToken`: the bot token as a secret reference (default `secret:DISCORD_BOT_TOKEN`; store it with `notre secrets set DISCORD_BOT_TOKEN`).
3. `chat-bridge.prompters`, `chat-bridge.promptChannels`: who may start turns from Discord (`owner` by default, `all`, or Discord user ids) and in which channels (`all` bound ones by default, or channel ids).
4. `chat-bridge.platform`: `discord` (default) or `slack`; on Slack, `chat-bridge.slackChannel`, `chat-bridge.slackToken` (default `secret:SLACK_BOT_TOKEN`) and `chat-bridge.slackSigningSecret` (default `secret:SLACK_SIGNING_SECRET`).
5. `chat-bridge.enabled`: load the plugin at all (default off).
