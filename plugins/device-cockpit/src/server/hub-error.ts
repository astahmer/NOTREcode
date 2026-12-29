import { isJsonObject, jsonArrayOf } from './json.ts'
import type { Json } from './json.ts'

export interface HubErrorTextOptions {
  readonly omit?: (text: string) => boolean
}

export const hubErrorText = (body: Json | null, options: HubErrorTextOptions = {}): string => {
  if (!isJsonObject(body)) {
    return ''
  }
  const pieces: Array<string> = []
  const add = (value: Json | undefined): void => {
    let text: string | null = null
    if (typeof value === 'string' && value.trim() !== '') {
      text = value.trim()
    } else if (isJsonObject(value)) {
      const message = value['message']
      if (typeof message === 'string' && message.trim() !== '') {
        text = message.trim()
      }
    }
    if (text !== null && options.omit?.(text) !== true) {
      pieces.push(text)
    }
  }
  add(body['error'])
  add(body['message'])
  for (const item of jsonArrayOf(body['errors']) ?? []) {
    if (typeof item === 'string') {
      add(item)
    } else if (isJsonObject(item)) {
      add(item['message'] ?? item['error'] ?? item)
    }
  }
  return [...new Set(pieces)].join(' ').slice(0, 2000)
}
