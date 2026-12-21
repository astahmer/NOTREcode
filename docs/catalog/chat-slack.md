---
readme: plugins/chat-slack/README.md
---

Slack as a platform the chat bridge mirrors threads into. It adds no command and no setting of its own: it hands the bridge a Slack connection (the Web API, with events heard through the Events API or a routing server's relay), and the bridge's `chat-bridge.*` settings say which channel, workspace and secrets it uses.

## Use cases

1. **Mirror threads into Slack**: with `chat-bridge` on and `chat-bridge.platform: slack`, `notre chat-bridge bind --thread <id> --remote` opens a Slack thread under a post in the configured channel.
2. **Bridge Discord and Slack together**: `chat-bridge.platforms: ["discord","slack"]` keeps each mirror on its own platform, and a routed installation answers both from one hub.
3. **Check the app**: `notre chat-bridge status --remote` reports whether the Slack app is connected and, when not, the one repair.

## Key settings

None: Slack is configured through `chat-bridge.slackChannel`, `chat-bridge.slackTeam`, `chat-bridge.slackToken` and `chat-bridge.slackSigningSecret`.
