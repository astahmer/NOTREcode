import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { modelsRecommend } from '@notrecode/models/contracts'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { messagesList, messagesSend, ThreadArchived, threadsGet, threadsRename, ThreadTitles, threadsTree } from '@notrecode/threads/contracts'
import { Cause, Effect } from 'effect'
import { agentNamedTitles } from './agent-named.ts'
import { type ThreadTitlesConfig, titlesAutomatically } from './config.ts'
import { readCurrentTitleContext } from './context.ts'
import {
  operations,
  type RetitleSkip,
  ThreadTitleAlreadyRunning,
  ThreadTitleModelNotChosen,
  ThreadTitleRefused,
  ThreadTitleRenamedMeanwhile,
  ThreadTitleUnavailable,
  type ThreadTitleSuggestion,
  threadsGenerateTitle,
  threadsRetitle,
  threadsSuggestTitle,
} from './contracts.ts'
import { firstExchangeMessages, firstExchangeOf, textOf } from './exchange.ts'
import { callTitleModel, type TitleRequest, type TitleRoute } from './model.ts'
import { readTitle, regenerateTitlePrompt, regenerateTitleSystem, titlePrompt, titleSystem } from './prompt.ts'
import { titleModelControl } from './ui-metadata.ts'

const maxTitleAnswerChars = 120

const suggestionOf = (config: ThreadTitlesConfig) => {
  const routeFor = (kernel: KernelShape, requested: string | undefined) =>
    Effect.gen(function* () {
      if (requested !== undefined) return { model: requested, account: null, effort: null } satisfies TitleRoute
      if (config.model !== undefined) return config.model satisfies TitleRoute
      const recommendation = yield* kernel.invoke(modelsRecommend, {})
      if (!recommendation.usable || recommendation.recommended === null)
        return yield* new ThreadTitleUnavailable({
          message: 'no model can suggest a thread title on this installation',
          hint: `Add an account (\`notre accounts add\`), or name a model in Settings › Plugins › Generated titles. ${recommendation.reason}`,
        })

      return { model: recommendation.recommended, account: null, effort: null } satisfies TitleRoute
    })

  const maxOutputTokens = config.maxOutputTokens === undefined ? {} : { maxOutputTokens: config.maxOutputTokens }
  const requestFor = (kernel: KernelShape, input: typeof threadsSuggestTitle.input.Type) =>
    Effect.gen(function* () {
      if (input.source === 'current-thread') {
        const thread = yield* kernel.invoke(threadsGet, { thread: input.thread })
        const conversation = yield* readCurrentTitleContext(kernel, thread.id)
        if (conversation === '')
          return yield* new ThreadTitleUnavailable({
            message: 'the thread has no messages to name it from',
            hint: 'Send the thread a message, then ask for a title again.',
          })
        return {
          request: {
            system: regenerateTitleSystem,
            prompt: regenerateTitlePrompt({ currentTitle: thread.title, conversation }),
            ...maxOutputTokens,
          } satisfies TitleRequest,
          currentTitle: thread.title,
        }
      }
      const page = yield* kernel.invoke(messagesList, { thread: input.thread, order: 'asc', limit: firstExchangeMessages })
      const exchange = firstExchangeOf(page.messages)
      if (exchange === undefined)
        return yield* new ThreadTitleUnavailable({
          message: 'the thread has no message from a person to name it from',
          hint: 'Send the thread its first message, then ask for a title again.',
        })

      return {
        request: {
          system: titleSystem,
          prompt: titlePrompt({
            prompt: textOf(exchange.prompt),
            answer: exchange.answer === undefined || exchange.answer.id === exchange.prompt.id ? '' : textOf(exchange.answer),
          }),
          ...maxOutputTokens,
        } satisfies TitleRequest,
        currentTitle: undefined,
      }
    })

  return (input: typeof threadsSuggestTitle.input.Type) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const route = yield* routeFor(kernel, input.model)
      const { request, currentTitle } = yield* requestFor(kernel, input)
      const answer = yield* callTitleModel(kernel, route, request)
      const read = readTitle(answer.text)
      if (read === '')
        return yield* new ThreadTitleRefused({
          answer: answer.text.slice(0, 200),
          message: `the title model ${answer.model} answered no title`,
          hint: 'Retry once; if it happens again, name another model in Settings › Plugins › Generated titles.',
        })
      const keptTitle = currentTitle !== undefined && read === currentTitle ? currentTitle : undefined
      if (keptTitle === undefined && read.length > maxTitleAnswerChars)
        return yield* new ThreadTitleRefused({
          answer: answer.text.slice(0, 200),
          message: `the title model ${answer.model} answered a text too long for a title (${read.length} characters)`,
          hint: 'Retry once; if it happens again, name another model in Settings › Plugins › Generated titles.',
        })

      return {
        title: keptTitle ?? ThreadTitles.fromMessage(read),
        suggestedBy: 'thread-titles/model',
        model: answer.model,
        costMicros: answer.costMicros,
      } satisfies ThreadTitleSuggestion
    }).pipe(Effect.withSpan('thread title suggest', { attributes: { source: input.source ?? 'first-exchange' } }))
}

/** Whether `threadId` hangs under its parent as a subagent's own thread (a CLI subagent's mirror or a delegation). */
const subagentThreadOf = (kernel: KernelShape, threadId: string) =>
  kernel.invoke(threadsTree, { threadId }).pipe(
    Effect.map(tree => tree.nodes.some(node => node.thread.id === threadId && (node.parent?.kind === 'subagent' || node.parent?.kind === 'delegation'))),
    Effect.orElseSucceed(() => false),
  )

const generateTitle = (config: ThreadTitlesConfig, running: Set<string>) => (input: typeof threadsGenerateTitle.input.Type) =>
  Effect.suspend(() =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const thread = yield* kernel.invoke(threadsGet, { thread: input.thread })
      if (running.has(thread.id))
        return yield* new ThreadTitleAlreadyRunning({
          message: 'a title is already being generated for this thread',
          hint: 'Wait for that title to finish, then ask again if it is still not right.',
        })
      running.add(thread.id)
      const body = Effect.gen(function* () {
        if (thread.archivedAt !== null)
          return yield* new ThreadArchived({ thread: thread.id, hint: 'archived threads are read-only; `threads.unarchive` restores it' })
        if (config.model === undefined)
          return yield* new ThreadTitleModelNotChosen({
            message: 'No title model is chosen.',
            hint: 'Choose one in Settings › Plugins › Generated titles.',
          })
        const configured = config.model.model
        const suggestion = yield* kernel
          .invoke(threadsSuggestTitle, { thread: thread.id, source: 'current-thread' })
          .pipe(
            Effect.catchTag('ModelError', error =>
              Effect.fail(new ThreadTitleUnavailable({ message: `the title model ${configured} could not answer: ${error.message}`, hint: error.hint })),
            ),
          )
        const model = suggestion.model ?? configured
        if (suggestion.title === thread.title)
          return {
            thread: thread.id,
            title: thread.title,
            previousTitle: thread.title,
            outcome: 'unchanged' as const,
            model,
          }
        const renamed = yield* kernel.invoke(threadsRename, { thread: thread.id, title: suggestion.title, expectedTitle: thread.title }).pipe(
          Effect.catchTag('ThreadTitleChanged', error =>
            Effect.fail(
              new ThreadTitleRenamedMeanwhile({
                message: `the thread is titled “${error.title}” now, not “${thread.title}”: the title generated meanwhile was not written`,
                hint: 'The thread keeps the title it has now; ask for a new title again if you still want one.',
              }),
            ),
          ),
        )

        return {
          thread: renamed.id,
          title: renamed.title,
          previousTitle: thread.title,
          outcome: 'renamed' as const,
          model,
        }
      }).pipe(Effect.withSpan('thread title generate', { attributes: { thread: thread.id } }))

      return yield* body.pipe(Effect.ensuring(Effect.sync(() => running.delete(thread.id))))
    }),
  )

/**
 * Retitles a thread once, after its first answer: a thread a person started (no fork or import), or a subagent's thread
 * whose title is still the generic one (`Subagent`) or the first line of its task, and only if nobody renamed it while the
 * title was asked for. A title a person typed is never replaced.
 */
const retitle = (input: typeof threadsRetitle.input.Type) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsGet, { thread: input.thread })
    const kept = (skipped: RetitleSkip) => ({ title: thread.title, renamed: false, skipped })
    if (thread.temporary === true) return kept('not-started-by-a-person')
    if (thread.forkedFrom !== null || thread.importedFrom !== null) return kept('not-started-by-a-person')
    const page = yield* kernel.invoke(messagesList, { thread: thread.id, order: 'asc', limit: firstExchangeMessages })
    const exchange = firstExchangeOf(page.messages)
    if (exchange === undefined || exchange.answer?.id !== input.answer) return kept('not-first-answer')
    const byPerson = thread.createdBy.kind === 'human'
    if (!byPerson && !(yield* subagentThreadOf(kernel, thread.id))) return kept('not-started-by-a-person')
    const unnamed =
      thread.title === 'Subagent' ||
      thread.title === ThreadTitles.fromMessage(textOf(exchange.prompt)) ||
      thread.title === ThreadTitles.fromParts(page.messages[0]?.parts ?? [])
    if (!unnamed) return kept('named')
    const suggestion = yield* kernel.invoke(threadsSuggestTitle, { thread: thread.id })
    if (suggestion.title === thread.title) return kept('same-title')
    const renamed = yield* kernel
      .invoke(threadsRename, { thread: thread.id, title: suggestion.title, expectedTitle: thread.title })
      .pipe(Effect.catchTag('ThreadTitleChanged', error => Effect.succeed({ same: error } as const)))
    if ('same' in renamed) return { title: renamed.same.title, renamed: false, skipped: 'renamed-meanwhile' as const }

    return { title: renamed.title, renamed: true, skipped: null }
  }).pipe(Effect.withSpan('thread title retitle', { attributes: { thread: input.thread } }))

/**
 * Generated thread titles: on by default, idle at its default until a title model is chosen (or automatic titles are
 * set to always): no model call or agent brief on its own then.
 */
export const threadTitlesPlugin = (config: ThreadTitlesConfig = {}) =>
  definePlugin({
    id: 'thread-titles',
    version: '0.1.0',
    operations,
    setup: Effect.sync(() => {
      const running = new Set<string>()
      return [
        whenLoaded(
          exposeTools({
            name: 'thread-titles',
            entries: [
              { _tag: 'Tool', operation: threadsGenerateTitle.id },
              {
                _tag: 'Internal',
                operation: threadsSuggestTitle.id,
                reason: 'the title hook and the thread header ask for it; a model spend a person starts, never an agent tool',
              },
              { _tag: 'Internal', operation: threadsRetitle.id, reason: 'the messages.send observer renames a thread after its first answer' },
            ],
          }),
        ),
        contributeUi({ plugin: 'thread-titles', entries: [titleModelControl] }),
        contribute(threadsSuggestTitle).impl({ name: 'model', strength: 'default', run: suggestionOf(config) }),
        contribute(threadsRetitle).impl({ name: 'first-answer', strength: 'default', run: retitle }),
        contribute(threadsGenerateTitle).impl({ name: 'title-model', strength: 'default', run: generateTitle(config, running) }),
        // No title model on this installation: the answering agent names the thread instead, as it names a subagent.
        ...agentNamedTitles(config),
        contribute(messagesSend).observe({
          name: 'title-after-first-answer',
          tap: event => {
            if (event._tag !== 'Succeeded' || !titlesAutomatically(config)) return Effect.void
            const message = event.output
            if (message.author.kind !== 'agent' || message.seq > firstExchangeMessages || textOf(message) === '') return Effect.void
            return Kernel.pipe(
              Effect.flatMap(kernel => kernel.invoke(threadsRetitle, { thread: message.thread, answer: message.id })),
              Effect.asVoid,
              Effect.catchCause(cause =>
                Effect.logWarning(
                  `thread ${message.thread} keeps its first-message title: ${Cause.pretty(cause)}; rename it from the thread list, or check the title model in Settings › Plugins › Generated titles`,
                ),
              ),
            )
          },
        }),
      ]
    }),
  })
