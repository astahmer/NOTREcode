---
readme: plugins/federation-discovery/README.md
recordings: plugins/federation-discovery/artifacts/discovery-session.txt
---

Opt-in public discovery: signed, expiring, revocable entries for agents, skills, packs and compute offers that other installations search over federation. Off by default.

## Use cases

1. **Publish a useful agent**: other installations find it by search and verify your signature.
2. **Find a skill someone already wrote**: `discovery.peerSearch` asks your peers before you write it yourself.
3. **Withdraw something you published**: revoke an entry and peers stop finding it; an entry nobody renews expires on its own after `federation-discovery.ttlSeconds`.

## Key settings

1. `federation-discovery.ttlSeconds`: how long a published entry stays valid before it must be renewed.
