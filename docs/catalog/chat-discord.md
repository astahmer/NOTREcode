---
readme: plugins/chat-discord/README.md
---

Discord as the platform the chat bridge mirrors threads into. It adds no command and no setting of its own: it hands the bridge a Discord connection (the Gateway, or the Cloudflare relay), and the bridge's `chat-bridge.*` settings say which server, channel and token it uses.

## Use cases

1. **Mirror threads into Discord**: with `chat-bridge` on, `notre chat-bridge bind --thread <id> --remote` opens a public Discord thread through this platform.
2. **Connect through the relay**: `chat-bridge.transport: relay` reaches Discord through the Cloudflare chat-bridge Worker instead of a resident Gateway connection.
3. **Check the bot**: `notre chat-bridge status --remote` reports whether the Discord bot is connected and, when not, the one repair.

## Key settings

None: Discord is configured through `chat-bridge.discordGuild`, `chat-bridge.discordChannel` and `chat-bridge.discordToken`.
