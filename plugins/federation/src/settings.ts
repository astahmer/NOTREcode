import { Schema } from 'effect'
import { RedactionSettings } from './redaction.ts'

/** `plugins.builtin.federation.config`: publish this installation's identity and peer-facing HTTP app. */
export const FederationSettings = Schema.Struct({
  /**
   * The URL peers reach this installation at. Default `http://<server.host>:<server.port>`; required when that is not
   * reachable. Behind NAT, the `relays://…/<did>` URL `relay.pair` returns on a peer (the relay built-in must be on).
   */
  publicUrl: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^(?:https?|relays?):\/\/[^\s]+$/))),
  /** What is redacted before anything leaves through federation. Default: on, built-in secret shapes plus the home path as `~`. */
  redaction: Schema.optionalKey(RedactionSettings).annotate({
    description:
      'What federation redacts from every call to another installation, answer and stream: on by default with credential shapes and the home folder as ~.',
  }),
  /**
   * How long one request to a peer may take before it fails as unreachable, in milliseconds. Default 10 000; a wedged
   * peer then costs one deadline instead of holding the call for as long as its socket stays open.
   */
  peerTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 120_000 }))),
})
export type FederationSettings = typeof FederationSettings.Type
