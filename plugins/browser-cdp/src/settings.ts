import { SecretReference } from '@notrecode/runtime-contracts/secret-reference'
import { Schema } from 'effect'

/** Where the browser is. Its address alone drives it, so one with a token in it is kept as a secret. */
const Endpoint = Schema.Union([SecretReference, Schema.String.check(Schema.isPattern(/^(?:https?|wss?):\/\/\S+$/u))])

export const BrowserCdpSettings = Schema.Struct({
  endpoint: Schema.optionalKey(Endpoint).annotate({
    description:
      'Where the browser answers the DevTools protocol: `http://127.0.0.1:9222`, the `wss://…` address a hosted browser gives you, or `secret:ALIAS` when that address holds a token.',
  }),
  label: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'What the Browser panel calls this browser. “Your Chrome (CDP)” by default.',
  }),
  profile: Schema.optionalKey(Schema.Literals(['fresh', 'own'])).annotate({
    default: 'fresh',
    description:
      'Fresh (default) opens each thread in a private window of that browser, without its sign-ins. Own opens the pages among your own tabs, signed in as you: agents can then act on every site in your name.',
  }),
})
export type BrowserCdpSettings = typeof BrowserCdpSettings.Type
