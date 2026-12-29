/* oxlint-disable antislop/no-export-bag -- the JSON line and object parsing helpers are shared by the hub protocols, device platforms, fakes and tests; a namespace class would only add a level between them. */
import { Option, Schema } from 'effect'

const textDecoder = new TextDecoder()

export type Json = Schema.Json
export type JsonObject = Schema.JsonObject

const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const decodeJsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json))

export const parseJsonLine = (text: string): Json | null => {
  const parsed = decodeJsonText(text)
  return Option.isSome(parsed) ? parsed.value : null
}

export const isJsonObject = (value: Json | null | undefined): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

export const jsonArrayOf = (value: Json | null | undefined): ReadonlyArray<Json> | null => {
  if (value === null || value === undefined) {
    return null
  }
  const parsed = decodeJsonArray(value)
  return Option.isSome(parsed) ? parsed.value : null
}

export const decodeJsonBytes = (bytes: Uint8Array): Json | null => {
  const text = textDecoder.decode(bytes)
  return text.trim() === '' ? null : parseJsonLine(text)
}
