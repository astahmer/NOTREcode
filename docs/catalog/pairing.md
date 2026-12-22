---
readme: plugins/pairing/README.md
---

Pair one installation with another: which pairing methods are installed, minting and joining an offer, and the owner deciding who gets in. This built-in is the contract and seam; the methods ship with the plugins that run them (relay's link and code, assist's invite). Off by default.

## Use cases

1. **Pair a phone or a helper**: the relay's `link` and `code` methods implement `pairing.offer` and `pairing.accept`, and `notre pairing requests` lists who is waiting for the owner.
2. **Compare the code before letting someone in**: the owner answers a waiting request with `notre pairing decide`, the code both screens show read before the door opens.
3. **Add a new method**: a plugin appends its row to `pairing.methods` and matches its id on the method-scoped operations, without this plugin knowing what a carrier is.
