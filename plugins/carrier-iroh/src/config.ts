import { Schema } from 'effect'

/**
 * `plugins.builtin.carrier-iroh.config`. The plugin is opt-in and off by default (`enabledByDefault: false` at its
 * entry, like the relay): iroh contacts a third party's relay for hole punching, and the LAN and relay paths already
 * work without it. `IrohCarriers` is the capability a consumer (a carrier-picking operation, the host's serve loop)
 * reads from the context; without the plugin it is absent and the path ladder skips iroh.
 */
export const IrohOptions = Schema.Struct({
  /**
   * The iroh relays: hole-punch coordination and the last-resort path when UDP cannot get through. Unset means n0's
   * public relays (a third party that sees the endpoint ids and addresses, never the channel's plaintext). `[]` means no
   * relay at all: only LAN and address-known direct paths, so n0 is never contacted. A self-hosted `iroh-relay` is named
   * here instead (`https://relay.example.com`), one URL per relay.
   */
  relays: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(/^https?:\/\//u)))).annotate({
    description:
      "The iroh relays: hole-punch coordination and the last-resort path when UDP cannot get through. Unset means n0's public relays (a third party that sees the endpoint ids and addresses, never the channel's plaintext). `[]` means no relay at all: only LAN and address-known direct paths, so n0 is never contacted. A self-hosted `iroh-relay` is named here instead (`https://relay.example.com`), one URL per relay.",
  }),
  /** Local address the endpoint binds. Default `0.0.0.0:0`: any interface, an ephemeral port. */
  bindAddr: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[^\s:]+:\d{1,5}$/u))).annotate({
    description: 'Local address the endpoint binds. Default `0.0.0.0:0`: any interface, an ephemeral port.',
  }),
})
export type IrohOptions = typeof IrohOptions.Type

/** Which relays an endpoint configures, resolved once from the config. */
export type IrohRelaySetting = 'n0' | 'off' | { readonly urls: ReadonlyArray<string> }

/**
 * `relays` unset is n0 (the person opted into the plugin, and n0 is what makes hole punching work); `relays: []` is no
 * relay at all. The distinction is the whole point of the field, so it is resolved here and tested on its own.
 */
export const relaySettingOf = (options: IrohOptions): IrohRelaySetting =>
  options.relays === undefined ? 'n0' : options.relays.length === 0 ? 'off' : { urls: options.relays }

/** The address the endpoint binds; any interface with an ephemeral port unless configured. */
export const bindAddressOf = (options: IrohOptions): string => options.bindAddr ?? '0.0.0.0:0'
