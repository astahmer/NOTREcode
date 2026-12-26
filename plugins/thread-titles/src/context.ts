/* oxlint-disable antislop/no-export-bag -- the title context seam: the bounded read, the 8,000-character budget and the cut helper are what the current-thread prompt and its tests read together; a namespace class would only add a level between the budget and each step that spends it. */
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { type Message, messagesList } from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Effect } from 'effect'

export const titleContextChars = 8_000
const titleMessageChars = 2_000
const titleLaterPersonMinChars = 160
const titleAnswersReserveChars = 2_000

const omittedMarker = '[Earlier content truncated]\n\n'
const truncatedMarker = '\n[Content truncated]\n'
const firstPageMessages = 50
const newestPersonPages = 1
const newestAnswerPages = 2
const newestPageSize = 50

export const cutTitleText = (text: string, budget: number): string => {
  if (text.length <= budget) return text
  if (budget <= truncatedMarker.length) return ''
  const available = budget - truncatedMarker.length
  let head = Math.ceil(available / 2)
  let tail = available - head
  const lastHead = text.charCodeAt(head - 1)
  if (lastHead >= 0xd800 && lastHead <= 0xdbff) head -= 1
  const firstTail = text.charCodeAt(text.length - tail)
  if (tail > 0 && firstTail >= 0xdc00 && firstTail <= 0xdfff) tail -= 1
  return `${text.slice(0, head)}${truncatedMarker}${tail > 0 ? text.slice(-tail) : ''}`
}

const textOfParts = (message: Message): string =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')
    .trim()

const automatedKinds = new Set(['agent-mail'])
const isAutomated = (message: Message): boolean =>
  message.parts.some(part => part._tag === 'Extension' && (automatedKinds.has(part.kind) || part.kind.startsWith('thread-notify.')))

const textOf = (message: Message): string => (isAutomated(message) ? '' : textOfParts(message))

const personText = (message: Message): string => (message.author.kind === 'human' ? textOf(message) : '')
const answerText = (message: Message): string => (message.author.kind === 'agent' ? textOf(message) : '')

interface Section {
  readonly id: string
  readonly seq: number
  readonly prefix: string
  readonly text: string
}

const sectionOf = (role: 'person' | 'assistant', message: Message, text: string): Section => ({
  id: message.id,
  seq: message.seq,
  prefix: role === 'person' ? 'PERSON:\n' : 'ASSISTANT:\n',
  text,
})

export const formatTitleConversation = (input: {
  readonly first: Section | undefined
  readonly laterPeople: ReadonlyArray<Section>
  readonly answers: ReadonlyArray<Section>
}): string => {
  const selected = new Map<string, { readonly seq: number; readonly text: string }>()
  let truncated = false
  let remaining = titleContextChars - omittedMarker.length
  const add = (section: Section, budget: number) => {
    if (selected.has(section.id)) return
    const limit = Math.min(budget, remaining) - section.prefix.length - 2
    if (limit <= truncatedMarker.length) return
    const contents = cutTitleText(section.text, limit)
    if (contents === '') return
    if (contents !== section.text) truncated = true
    const text = section.prefix + contents
    selected.set(section.id, { seq: section.seq, text })
    remaining -= text.length + 2
  }

  if (input.first !== undefined) add(input.first, titleMessageChars)
  const share = Math.max(titleLaterPersonMinChars, Math.floor((remaining - titleAnswersReserveChars) / Math.max(1, input.laterPeople.length)))
  for (const section of input.laterPeople) {
    const room = remaining - titleAnswersReserveChars
    if (room < titleLaterPersonMinChars + section.prefix.length + 2) break
    add(section, Math.min(titleMessageChars, share, room))
  }
  for (const section of input.answers) {
    if (remaining <= section.prefix.length + 2 + truncatedMarker.length) break
    add(section, titleMessageChars)
  }

  const kept = [...selected.values()].toSorted((left, right) => left.seq - right.seq).map(entry => entry.text)
  const omitted =
    truncated ||
    (input.first !== undefined && !selected.has(input.first.id)) ||
    input.laterPeople.some(section => !selected.has(section.id)) ||
    input.answers.some(section => !selected.has(section.id))
  if (kept.length === 0) return ''
  return `${omitted ? omittedMarker : ''}${kept.join('\n\n')}`
}

const newestOf = Effect.fn('title newest messages')(function* (kernel: KernelShape, thread: string, author: 'human' | 'agent', pages: number) {
  const { messages } = yield* MessagePages.upTo(input => kernel.invoke(messagesList, input), {
    query: { thread, author, order: 'desc', view: 'page', limit: newestPageSize },
    atMost: pages * newestPageSize,
  })

  return messages
})

export const readCurrentTitleContext = Effect.fn('title read current context')(function* (kernel: KernelShape, thread: string) {
  const firstPage = yield* kernel.invoke(messagesList, { thread, order: 'asc', limit: firstPageMessages, view: 'page' })
  const newestPeople = yield* newestOf(kernel, thread, 'human', newestPersonPages)
  const newestAnswers = yield* newestOf(kernel, thread, 'agent', newestAnswerPages)

  const firstPersonMessage = firstPage.messages.find(message => personText(message) !== '')
  const newestPerson = newestPeople.findLast(message => personText(message) !== '')
  const firstText = firstPage.messages.find(message => textOf(message) !== '')
  let firstSection: Section | undefined
  if (firstPersonMessage !== undefined) firstSection = sectionOf('person', firstPersonMessage, personText(firstPersonMessage))
  else if (newestPerson !== undefined) firstSection = sectionOf('person', newestPerson, personText(newestPerson))
  else if (firstText !== undefined) firstSection = sectionOf(firstText.author.kind === 'agent' ? 'assistant' : 'person', firstText, textOf(firstText))
  const seen = new Set<string>([firstSection?.id ?? ''])
  const laterPeople = newestPeople.flatMap(message => {
    const text = personText(message)
    if (text === '' || seen.has(message.id)) return []
    seen.add(message.id)

    return [sectionOf('person', message, text)]
  })
  const answers = newestAnswers.flatMap(message => {
    const text = answerText(message)
    if (text === '' || seen.has(message.id)) return []
    seen.add(message.id)

    return [sectionOf('assistant', message, text)]
  })

  return formatTitleConversation({ first: firstSection, laterPeople, answers })
})
