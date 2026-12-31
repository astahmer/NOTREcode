import { Schema } from 'effect'

/**
 * The plugin's settings, decoded once from `plugins.builtin.tailscale.config`. Everything is optional so a boot with
 * no config runs `tailscale` from `PATH`; the defaults are named in the descriptions the settings registry shows.
 */
export const TailscaleOptions = Schema.Struct({
  /** The program to run instead of `tailscale` from `PATH`. Default: `tailscale`. */
  binary: Schema.optionalKey(Schema.String).annotate({
    description: 'The tailscale program to run. Default: `tailscale` from `PATH`.',
  }),
  /** How long one read-only call may take before it is killed. Taildrop sends get 300 s regardless. Default: 10. */
  timeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 }))).annotate({
    description: 'How long one tailscale call may take before it is stopped, in seconds. Taildrop sends get 300. Default: 10.',
  }),
  /** The HTTPS port `notre tailscale serve start` asks for. Default: 8444, because 443 is often another server's already. */
  serveHttpsPort: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))).annotate({
    description: 'The HTTPS port `notre tailscale serve start` serves this notrecode on. Default: 8444.',
  }),
  /** The port a `notre serve` on a tailnet machine listens on, used by the Add a machine… suggestions. Default: 7340. */
  notrePort: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))).annotate({
    description: 'The port a notrecode on another tailnet machine serves on, used when suggesting machines to pair. Default: 7340.',
  }),
})
export type TailscaleOptions = typeof TailscaleOptions.Type

/** The settings a plugin instance runs with, after the defaults. */
export interface TailscaleSettings {
  readonly binary: string
  readonly timeoutSeconds: number
  readonly serveHttpsPort: number
  readonly notrePort: number
}

export const resolveTailscaleSettings = (options: TailscaleOptions = {}): TailscaleSettings => ({
  binary: options.binary ?? 'tailscale',
  timeoutSeconds: options.timeoutSeconds ?? 10,
  serveHttpsPort: options.serveHttpsPort ?? 8444,
  notrePort: options.notrePort ?? 7340,
})
