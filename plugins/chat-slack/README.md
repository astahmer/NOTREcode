# @notrecode/chat-slack

Slack as a chat-bridge platform: the `chat-slack` built-in offers the bridge's `chatPlatforms` contribution point a
Slack adapter (Web API client, signed Events API and interaction deliveries, routed relay pulls). It loads no plugin of
its own; the adapter and the fetch client load on the bridge's first use. Settings live under `chat-bridge.*`
(`platform: slack` or `platforms: [discord, slack]`).
