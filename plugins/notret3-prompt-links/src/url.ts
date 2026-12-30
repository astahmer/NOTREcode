/* oxlint-disable antislop/no-export-bag -- one URL parameter vocabulary: the names, decoding a search string, clearing them and building a link */
import { Option, Schema } from 'effect'
import { PromptLinkParams, type PromptLinkParams as PromptLinkFields } from './contracts.ts'

/** The URL parameter names a prompt link carries, in the order a made link writes them. */
export const promptLinkParamNames = ['prompt', 'repo', 'provider', 'model', 'pr'] as const

const decodeParams = Schema.decodeUnknownOption(PromptLinkParams)

/** The prompt link parameters a search string carries, or null when it carries none. Decoded once through Schema. */
export const readPromptLinkParams = (search: string): PromptLinkFields | null => {
  const params = new URLSearchParams(search)
  const carried: Record<string, string> = {}
  for (const name of promptLinkParamNames) {
    if (!params.has(name)) continue
    const value = params.get(name)
    if (value !== null) carried[name] = value
  }
  if (Object.keys(carried).length === 0) return null
  const decoded = decodeParams(carried)
  return Option.getOrNull(decoded)
}

/** `search` without the prompt link parameters; the other parameters and their order stay. */
export const withoutPromptLinkParams = (search: string): string => {
  const params = new URLSearchParams(search)
  for (const name of promptLinkParamNames) params.delete(name)
  const query = params.toString()
  return query === '' ? '' : `?${query}`
}

/** The root-relative path of a prompt link (`/?prompt=…`), or an absolute URL when `origin` is given. */
export const promptLinkUrl = (fields: PromptLinkFields, origin = ''): string => {
  const params = new URLSearchParams()
  for (const name of promptLinkParamNames) {
    const value = fields[name]
    if (value !== undefined && value !== '') params.set(name, value)
  }
  const path = `/?${params.toString()}`
  const base = origin.replace(/\/+$/u, '')
  return base === '' ? path : `${base}${path}`
}
