# @notrecode/carrier-iroh

The iroh carrier of the path ladder: the same end-to-end channel the relay carries, over one QUIC connection and one
bi-stream between two installations that already know each other's did:key. No port is opened, no relay is needed on a
LAN or when a direct path is known, and hole punching is coordinated by iroh relays when UDP has to cross NAT. Opt-in
and **off by default**, like `@notrecode/relay`, because iroh's relays are a third party.

Plan and decisions: .tmp/plans/help-link.md §7 and "Decisions 2026-11-26" (the help-session plan). Proven on
this machine first by the `poc/iroh-carrier` proof of concept (removed once this plugin landed; its README stays in history): `@number0/iroh` 1.2.0 loads on Node and Bun,
the endpoint id **is** the key our did:key embeds, and two loopback endpoints echo with relays disabled.

## What it is

```
host                                      iroh (QUIC + TLS)                             helper
IrohCarrier.listen(identity) ── reach {did, endpoint, addresses, relayUrl} ──▶ pair with the reach
  accept → Carrier ◀───────────── one bi-stream, 2-byte length framing ─────────────▶ dial(identity, did, reach)
```

- **The key is unchanged.** The installation's Ed25519 seed is the iroh secret key, so the endpoint id a peer dials is
  the key the did:key embeds: dialing takes the did from the offer, not a second identity (plan §7.2).
- **Records are opaque.** The carrier frames what it is given with a 2-byte big-endian length (max 65 535 B, refused
  above it; the channel reads that bound as `maxRecordBytes` and splits a longer message into several records) and never
  reads a key or a plaintext frame. `@notrecode/relay`'s `channel.ts` handshake, match code (`SAS`),
  record counters and key ratchet run unchanged over it, so QUIC-TLS is an extra layer and never the trust anchor.
- **The path is reported, both sides.** `Carrier.path.kind` is `iroh-direct` or `iroh-relayed`, `via` the selected
  address or relay URL from `connection.paths()`, so both screens can say `direct (iroh) 127.0.0.1:51358` or
  `via relay`. iroh upgrades a relayed path to a direct one natively; the channel never re-handshakes for it.
- **No n0 unless asked.** `iroh.relays` unset means n0's public relays (hole punching and the last-resort path);
  `iroh.relays: []` means disabled — LAN and address-known direct paths only, which is what the tests run with; a list of
  URLs names a self-hosted `iroh-relay` instead.

## Config (`plugins.builtin.carrier-iroh.config`)

| field      | default     | what                                                                                                                                                                                                   |
| ---------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `relays`   | unset → n0  | iroh relays for hole-punch coordination and the last-resort path. `[]` disables them entirely (no third party sees an address or endpoint id); `["https://relay.example.com"]` names your own instead. |
| `bindAddr` | `0.0.0.0:0` | The local address the endpoint binds. Tests use `127.0.0.1:0`.                                                                                                                                         |

## Entries

| Entry                             | Exports                                                                                                                                                                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@notrecode/carrier-iroh`         | `IrohCarrier` (service), `irohCarrierLayer(options)`, `makeIrohCarrier(options)`, `irohDirectCarrier(carriers)`, `IrohOptions`, `relaySettingOf`, `IrohUnavailable`, `IrohCarrierFailed`, `carrierIrohPlugin(options)` |
| `@notrecode/carrier-iroh/builtin` | `carrierIrohBuiltin`: the built-in entry as data (config Schema, manifest), loading the binding only when enabled                                                                                                      |
| `@notrecode/carrier-iroh/carrier` | `IrohCarrier`, `irohCarrierLayer`, `makeIrohCarrier`, `maxRecordBytes`, the `IrohCarriers`/`IrohReach` types                                                                                                           |

The capability is a Context service, not an operation: a `Carrier` is a live socket, not a serializable value, so the
carrier family stays a seam between plugins (the way `RelayPeerApp` and `ModelsConfig` are). A consumer that races
carriers reads `Effect.serviceOption(IrohCarrier)` and falls back to LAN and the relay when it is absent; `makeIrohCarrier`
constructs one from config directly (`modelsPlugins`' shape).

```ts
const carriers = yield * IrohCarrier
const listening = yield * carriers.listen({ identity }) // reach first, then wait for a peer
const peer = yield * carriers.dial({ identity, did, addresses, relayUrl })
```

## Wiring (`carrier-iroh` built-in, off by default)

`src/builtin.ts` declares the built-in from `IrohOptions` and imports this package only when
it is enabled. Its setup probes the binding once and, when it loaded, registers `irohDirectCarrier(carriers)` in
`@notrecode/relay`'s `RelayCarriers` for as long as the generation lives. The relay then listens on iroh while
`relay.serve` runs, lists the iroh reach in `code` offers, and races it on a join: see the relay README's "Path ladder".
`IrohUnavailable` becomes the relay's `CarrierUnavailable` and `IrohCarrierFailed` its `CarrierDialFailed`, each with
its hint. Enable it with `notre plugins enable carrier-iroh`; `notre config set carrier-iroh.relays '[]'` keeps n0 out.

## Platforms

`@number0/iroh` 1.2.0 publishes prebuilds for darwin-arm64, linux x64/arm64 (gnu + musl) and win32. **Intel Macs have
none**: `loadIroh` answers `undefined`, `available` is `false`, `listen`/`dial` fail with `IrohUnavailable` (and its hint
names LAN direct and the relay), and the plugin still loads, so the ladder falls back instead of a failed generation.
Browsers are relay-only (iroh's WASM crate has no npm package) and workerd has no UDP, so the phone web app stays on the
relay.

## Tests

`pnpm exec vitest run plugins/carrier-iroh` runs two in-process endpoints with `relays: []` and the real relay channel:
handshake, both match codes equal, a sealed record in each direction, both sides reporting `iroh-direct`, a record past
the 2-byte bound refused, the n0 counters at zero and the home relay `null`, and the unavailable path. A platform with no
prebuild skips the transport tests; the unavailable, service and did:key tests run everywhere.

`test/race.test.ts` runs the path ladder end to end against a loopback relay: a serving installation listening on iroh,
a `code` offer listing `Iroh` then `Relay`, and `pairing.accept` winning on `iroh-direct` with the same path on both
sides; the relay fallback when the binding is absent on either side (an injected loader); and a losing iroh dial whose
endpoint is closed once the relay won.

## Limits (unproven here)

1. **Not cross-NAT, not two machines.** Hole punching needs an iroh relay, and no test contacts one; the relayed path
   (`iroh-relayed`) is untested for the same reason. Recipe: two networks, `relays` naming an `iroh-relay`, one offer's
   reach exchanged by any channel, then `dial`. File the result in [plans/17](../../plans/17-verification-debt.md).
2. **macOS may prompt "accept incoming connections"** for an unsigned binary binding UDP on `0.0.0.0`; the ladder must
   still succeed through the relay when the prompt is dismissed (plan §10.6).
3. **No bundler swap is wired yet.** `src/native.ts` is still the single module a per-target build replaces with a
   `require` of the embedded platform package (the trick the iroh PoC proved with a compiled Bun binary); no released
   `notre` bundle embeds it yet.
4. **Resumed sessions still use the relay.** The race covers the `code` join (pairing); a device's later sessions
   (`RelaySocket`) dial the relay until its credentials carry the reach.

## Files

| file                   | what                                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| `src/native.ts`        | the binding behind one module (the single adapter a bundler swaps per target)                   |
| `src/carrier.ts`       | `IrohCarrier` service, `makeIrohCarrier`, `listen`/`dial`, 2-byte framing, path from `paths()`  |
| `src/endpoint.ts`      | endpoint bind (Ed25519 seed, `applyMinimal`, relay setting), relay mode, dialable addresses     |
| `src/identity.ts`      | did:key → 32-byte endpoint id (base58btc + multicodec), checked against the federation identity |
| `src/config.ts`        | `IrohOptions`, `relaySettingOf` (`undefined → n0`, `[] → off`), `bindAddressOf`                 |
| `src/plugin.ts`        | the `carrier-iroh` plugin entry: decode config, probe the binding, register in `RelayCarriers`  |
| `src/direct.ts`        | `irohDirectCarrier`: the iroh carrier as the relay's `DirectCarrier` (listen, dial, errors)     |
| `test/carrier.test.ts` | the channel over two offline endpoints, n0 never configured, unavailable fallback, did decoding |
| `test/race.test.ts`    | the relay's race with iroh: iroh-direct wins, relay fallback, losing endpoint closed            |
