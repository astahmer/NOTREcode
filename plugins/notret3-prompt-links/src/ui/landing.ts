import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError, explainError } from '@notrecode/web-plugin/errors'
import { Effect, Option, Result, Schema } from 'effect'
import { PromptLinkDraft, PromptLinkNote, promptLinksOpen } from '../contracts.ts'
import { readPromptLinkParams, withoutPromptLinkParams } from '../url.ts'
import { pendingDrafts } from './pending.ts'

/**
 * A prompt link landing on the page (`/…?prompt=&repo=&provider=&model=`): reads the link’s parameters once, removes
 * them from the address bar, resolves them through `promptLinks.open`, offers the resolved draft to the new-thread
 * composer and opens a new-thread page for it. The draft is never sent. Anything the link could not apply (an unknown
 * project or model, hidden characters removed, an unsupported pull request link) shows as a notice with the next step;
 * a malformed link shows the hint and opens nothing.
 */

export const LandingMessage = UiSchema.TaggedEnum({
  Idle: {},
  Opened: { draft: PromptLinkDraft },
  Failed: { message: Schema.String, hint: Schema.String },
  Dismissed: {},
})
type LandingMessage = typeof LandingMessage.Type

const LandingModel = Schema.Struct({
  state: Schema.Literals(['idle', 'loading', 'opened', 'failed']),
  notes: Schema.Array(PromptLinkNote),
  message: Schema.String,
  hint: Schema.String,
  dismissed: Schema.Boolean,
})
type LandingModel = typeof LandingModel.Type

const InvalidShape = Schema.Struct({ message: Schema.String, hint: Schema.String })
const decodeInvalid = Schema.decodeUnknownOption(InvalidShape)

export class ReadPromptLink extends Command.Service<ReadPromptLink>()('prompt-links/Read', {
  args: {},
  success: LandingMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const location = globalThis.location
          if (location === undefined) return LandingMessage.Idle()
          const params = readPromptLinkParams(location.search)
          if (params === null) return LandingMessage.Idle()
          const remaining = withoutPromptLinkParams(location.search)
          if (typeof globalThis.history !== 'undefined')
            globalThis.history.replaceState(globalThis.history.state, '', `${location.pathname}${remaining}${location.hash}`)
          const answer = yield* Effect.result(client.invoke(promptLinksOpen, params))
          if (Result.isFailure(answer)) {
            const error = answer.failure
            const invalid = decodeInvalid(error)
            return Option.isSome(invalid)
              ? LandingMessage.Failed({ message: invalid.value.message, hint: invalid.value.hint })
              : LandingMessage.Failed({
                  message: describeError(error),
                  hint: 'Check the link’s parameters, or build a new one with `notre prompt-links make --prompt "…"`.',
                })
          }
          const draft = answer.success
          pendingDrafts.offer({ prompt: draft.prompt, project: draft.project?.path ?? '', model: draft.model })

          return LandingMessage.Opened({ draft })
        }).pipe(
          Effect.catch(error =>
            Effect.succeed(
              LandingMessage.Failed({
                message: explainError(error).text,
                hint: 'Open a new-thread page and paste the prompt, or reload the page to try the link again.',
              }),
            ),
          ),
        )
    }),
  )
}

const styles = {
  banner: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 1,
    paddingInline: 1.5,
    paddingBlock: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'sm',
    lineHeight: 'tight',
  }),
  text: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  title: css.class({ margin: 0, fontWeight: 'medium' }),
  line: css.class({ margin: 0, color: 'fg-muted', overflowWrap: 'anywhere' }),
  mark: css.class({ display: 'inline-block', width: '8px', height: '8px', marginRight: 0.75, backgroundColor: 'warning', transform: 'rotate(45deg)' }),
  failed: css.class({ color: 'danger-ink' }),
}

const hidden = (h: Html.H<LandingMessage>) => h.span.attr('hidden', '').attr('data-part', 'prompt-link-notice')

export const LandingNoDeps = Html.component({
  name: 'PromptLinkNotice',
  model: LandingModel,
  message: LandingMessage,
  events: IslandEvents,
}).make({
  init: $ => $.set({ state: 'loading', notes: [], message: '', hint: '', dismissed: false }).run(ReadPromptLink.make({})),
  update: {
    Idle: $ => $.evolve({ state: 'idle' }),
    Opened: ($, { draft }) =>
      $.evolve({ state: 'opened', notes: draft.notes, message: '', hint: '' })
        .emit(IslandEvents.RunCommand({ command: 'thread.new', input: {} }))
        .emit(IslandEvents.RunCommand({ command: 'composer.folder', input: { project: draft.project?.path ?? '' } })),
    Failed: ($, { message, hint }) => $.evolve({ state: 'failed', message, hint }),
    Dismissed: $ => $.evolve({ dismissed: true }),
  },
  view: (h, model) => {
    if (model.state === 'idle' || model.state === 'loading' || model.dismissed) return hidden(h)
    return h.div
      .style({ flex: '0 0 auto', minHeight: '0' })
      .class(styles.banner)
      .attr('data-part', 'prompt-link-notice')
      .attr('data-state', model.state)
      .attr('role', model.state === 'failed' ? 'alert' : 'status')
      .children(
        h.div
          .class(styles.text)
          .children(
            h.p.class(styles.title).children(model.state === 'failed' ? 'This prompt link could not be opened' : 'Prompt link opened a draft'),
            model.state === 'failed'
              ? [
                  h.p.class(classes(styles.line, styles.failed)).attr('data-part', 'prompt-link-error').children(model.message),
                  ...(model.hint === '' ? [] : [h.p.class(styles.line).attr('data-part', 'prompt-link-hint').children(model.hint)]),
                ]
              : [
                  h.p.class(styles.line).children('Read it before you send: nothing runs until you press Send.'),
                  ...model.notes.map(note => h.p.key(note.code).class(styles.line).attr('data-note', note.code).children(`${note.message} ${note.hint}`)),
                ],
          ),
        h.button
          .attr('type', 'button')
          .attr('data-dismiss', '')
          .attr('aria-label', 'Dismiss prompt link notice')
          .class(classes(buttonClasses.ghostSm, phoneTargets))
          .on('click', LandingMessage.Dismissed())
          .children('Dismiss'),
      )
  },
})

export const PromptLinkNotice = LandingNoDeps.pipe(Component.provide([ReadPromptLink.layer], { local: true }))

export default { component: PromptLinkNotice, events: IslandEvents } satisfies IslandModule
