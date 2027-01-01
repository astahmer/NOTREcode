import { type Contribution, contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesList, threadsList } from '@notrecode/threads/contracts'
import { OwnPrompts } from '@notrecode/threads/own-prompts'
import { Cache, Effect, Schema } from 'effect'
import { composerSuggestCandidates, type SuggestionCandidate, type SuggestionQuery } from './contracts.ts'

/**
 * The local sources of `composer.suggest`: each wraps `composer.suggestCandidates` and appends what it found, so a switched
 * off source is a contribution left out, and a plugin adds one the same way. They read through operations as the caller,
 * so what the caller may not read is never offered; an operation missing from this installation (its plugin is off) or a
 * read that fails offers nothing. Reads that walk several threads are kept for a short while, so a keystroke reads memory.
 */

/** How long a source keeps what it read: long enough for a typed sentence, short enough to see the prompt just sent. */
const keptFor = '30 seconds'
/** Threads of the project and the caller's messages in each the prompts source reads. */
const projectThreads = 20
const promptsPerThread = 50
/** Messages of this thread the words source reads. */
const threadMessages = 100
/** The candidates one source hands on at most. */
const perSource = 20
/** A line longer than this is a pasted text, not a sentence to finish; a word shorter than this is not worth a suggestion. */
const longestLine = 2_000
const shortestWord = 6

type Offer = (query: SuggestionQuery) => Effect.Effect<ReadonlyArray<SuggestionCandidate>, never, Kernel>

const appending = (name: string, offer: Offer): Contribution =>
  contribute(composerSuggestCandidates).around({
    name,
    wrap: next => query => Effect.zipWith(next(query), offer(query), (before, found) => [...before, ...found], { concurrent: true }),
  })

const startsLike = (text: string, typed: string): boolean => text.length > typed.length && text.toLowerCase().startsWith(typed.toLowerCase())

/** Counts each text once, keeping its newest time. */
const tally = (seen: Iterable<{ readonly text: string; readonly at: number }>) => {
  const byText = new Map<string, { text: string; at: number; count: number }>()
  for (const { text, at } of seen) {
    const held = byText.get(text)
    if (held === undefined) byText.set(text, { text, at, count: 1 })
    else {
      held.count += 1
      held.at = Math.max(held.at, at)
    }
  }

  return [...byText.values()]
}

/** The newest and most frequent first, at most `perSource`. */
const topOf = (rows: ReadonlyArray<{ readonly text: string; readonly at: number; readonly count: number }>) =>
  [...rows].sort((a, b) => b.count - a.count || b.at - a.at).slice(0, perSource)

const callerKey = Effect.map(CurrentInvocation, ({ participant }) => `${participant.id}\u0000${participant.installation ?? ''}`)

/** A short-lived cache whose lookup reads as the caller who asked. */
const kept = <A>(lookup: (key: string) => Effect.Effect<A, never, Kernel>) =>
  Cache.make({ lookup, capacity: 256, timeToLive: keptFor, requireServicesAt: 'lookup' })

/** The lines the caller wrote in the threads of one project, newest first. */
const readPrompts = Effect.fnUntraced(function* (project: string) {
  const kernel = yield* Kernel
  const { participant } = yield* CurrentInvocation
  const page = yield* kernel.invoke(threadsList, { project, limit: projectThreads, includeArchived: true, localOnly: true })
  const pages = yield* Effect.forEach(
    page.threads.filter(thread => thread.project === (project === '' ? null : project)),
    thread =>
      kernel
        .invoke(messagesList, { thread: thread.id, author: 'human', order: 'desc', limit: promptsPerThread, maxBytes: 200_000 })
        .pipe(Effect.orElseSucceed(() => ({ messages: [] }))),
    { concurrency: 4 },
  )
  const lines = pages.flatMap(({ messages }) =>
    messages
      .filter(message => OwnPrompts.wroteIt(participant, message))
      .flatMap(message =>
        OwnPrompts.textOf(message)
          .split('\n')
          .map(line => ({ text: line.trim(), at: message.at }))
          .filter(line => line.text.length >= shortestWord && line.text.length <= longestLine),
      ),
  )

  return tally(lines)
})

/** The sentences the caller wrote before in this thread's project: the current line completed from its start. */
export const promptsSource = Effect.gen(function* () {
  const cache = yield* kept((key: string) =>
    readPrompts(key.split('\u0000')[2] ?? '').pipe(Effect.orElseSucceed((): ReadonlyArray<{ text: string; at: number; count: number }> => [])),
  )

  return appending('prompts', query =>
    Effect.gen(function* () {
      const rows = yield* Cache.get(cache, `${yield* callerKey}\u0000${query.project ?? ''}`)

      return topOf(rows.filter(row => startsLike(row.text, query.line))).map(row => ({ ...row, reach: 'line' as const, source: 'prompts' }))
    }),
  )
})

/** Identifiers, names and paths: letters, digits and `_ . - /` between two letters or digits. */
const wordShape = /[\p{L}\p{N}_][\p{L}\p{N}_./-]*[\p{L}\p{N}_]/gu

/** The long words written in this thread, by anyone in it: the word at the caret completed. */
export const wordsSource = Effect.gen(function* () {
  const cache = yield* kept((key: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const thread = key.split('\u0000')[2] ?? ''
      const page = yield* kernel.invoke(messagesList, { thread, order: 'desc', limit: threadMessages, maxBytes: 400_000 })

      return tally(
        page.messages.flatMap(
          message =>
            OwnPrompts.textOf(message)
              .match(wordShape)
              ?.filter(word => word.length >= shortestWord)
              .map(word => ({ text: word, at: message.at })) ?? [],
        ),
      )
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<{ text: string; at: number; count: number }> => [])),
  )

  return appending('words', query =>
    Effect.gen(function* () {
      if (query.word.startsWith('/') || query.word.startsWith('@')) return []
      const rows = yield* Cache.get(cache, `${yield* callerKey}\u0000${query.thread}`)

      return topOf(rows.filter(row => startsLike(row.text, query.word))).map(row => ({ ...row, reach: 'word' as const, source: 'words' }))
    }),
  )
})

/** Reads an operation of another plugin by id, so this plugin needs none of their packages; missing or failed reads nothing. */
const readById = <A>(operation: string, input: Schema.Json, shape: Schema.Codec<A, unknown>, empty: A) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const answer = yield* kernel.invokeEncoded(operation, input)

    return yield* Schema.decodeUnknownEffect(shape)(answer)
  }).pipe(Effect.orElseSucceed(() => empty))

const Paths = Schema.Struct({ paths: Schema.Array(Schema.String) })

/** The paths of the thread's folder (`fs.mentions`, the .gitignore-aware walk) for a word that looks like a path. */
export const pathsSource: Offer = Effect.fn('composer paths suggest')(function* (query: SuggestionQuery) {
  const { word } = query
  const slash = word.indexOf('/', 1)
  if (word.startsWith('@') || (word.startsWith('/') && slash === -1) || !/[./]/u.test(word)) return []
  const { paths } = yield* readById('fs.mentions', { thread: query.thread, query: word, limit: 30 }, Paths, { paths: [] })
  const names = paths.flatMap(path => {
    if (startsLike(path, word)) return [path]
    const name = path.slice(path.lastIndexOf('/') + 1)

    return !word.includes('/') && startsLike(name, word) ? [name] : []
  })

  return [...new Set(names)].slice(0, perSource).map(text => ({ text, reach: 'word' as const, source: 'paths', at: 0, count: 1 }))
})

const SkillNames = Schema.Array(Schema.Struct({ name: Schema.String }))

/** A `/` word that starts like a skill's name. */
export const skillsSource = Effect.gen(function* () {
  const cache = yield* kept((thread: string) => readById('skills.list', { thread }, SkillNames, []))

  return appending('skills', query =>
    Effect.gen(function* () {
      if (!query.word.startsWith('/') || query.word.includes('/', 1)) return []
      const skills = yield* Cache.get(cache, query.thread)

      return skills
        .map(skill => `/${skill.name}`)
        .filter(text => startsLike(text, query.word))
        .slice(0, perSource)
        .map(text => ({ text, reach: 'word' as const, source: 'skills', at: 0, count: 1 }))
    }),
  )
})

const Contributions = Schema.Array(Schema.Struct({ _tag: Schema.String, slash: Schema.optionalKey(Schema.String) }))

/** A `/` word that starts like a message box command (the `ComposerCommand` entries plugins declare). */
export const commandsSource = Effect.gen(function* () {
  const cache = yield* kept(() => readById('ui.contributions', { evaluated: false }, Contributions, []))

  return appending('commands', query =>
    Effect.gen(function* () {
      if (!query.word.startsWith('/') || query.word.includes('/', 1)) return []
      const entries = yield* Cache.get(cache, '')
      const slashes = entries.flatMap(entry => (entry._tag === 'ComposerCommand' && entry.slash !== undefined ? [`/${entry.slash}`] : []))

      return [...new Set(slashes)]
        .filter(text => startsLike(text, query.word))
        .slice(0, perSource)
        .map(text => ({ text, reach: 'word' as const, source: 'commands', at: 0, count: 1 }))
    }),
  )
})

export const pathsContribution = appending('paths', pathsSource)
