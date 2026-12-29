import { processState } from '@notrecode/kernel/process-state'
import { parseMarkdown } from '../components/markdown.ts'

export const DESCRIPTION_PARSED_CACHE_LIMIT = 8

const parsedDescriptions = processState({
  key: '@notrecode/pr-cockpit/ui/pull-request-detail/description-parsed-cache#parsedDescriptions',
  make: () => new Map<string, ReturnType<typeof parseMarkdown>>(),
})

export const parsedDescriptionOf = (body: string): ReturnType<typeof parseMarkdown> => {
  const held = parsedDescriptions.get(body)
  if (held !== undefined) {
    parsedDescriptions.delete(body)
    parsedDescriptions.set(body, held)
    return held
  }
  const document = parseMarkdown(body)
  parsedDescriptions.set(body, document)
  if (parsedDescriptions.size > DESCRIPTION_PARSED_CACHE_LIMIT) {
    const oldest = parsedDescriptions.keys().next()
    if (!oldest.done) {
      parsedDescriptions.delete(oldest.value)
    }
  }
  return document
}

export const parsedDescriptionCacheSize = (): number => parsedDescriptions.size
