import { Option, Schema } from 'effect'

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ message: Schema.String })))

/** What both forges' answers share. */
export class ForgeAnswers {
  /** Why a forge refused, in its own words when its body names them, one bounded line either way. */
  static readonly message = (body: string): string =>
    Option.match(decodeMessage(body), { onNone: () => body, onSome: answer => answer.message })
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 200)
}
