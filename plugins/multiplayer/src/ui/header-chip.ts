import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Effect, Schema } from 'effect'
import { multiplayerSummary, ThreadSummary } from '../contracts.ts'

/**
 * Who can reach this thread, in its header next to Share (Google Docs' "Restricted / Anyone with the link" under its
 * Share button, Notion's "Shared" mark): `Private`, `Organization`, `2 guests · 1 public page`, `Reachable from the
 * internet`. Read once when the header draws, from `multiplayer.summary`; nothing polls. A press opens Share, where the
 * reach is changed. A thread the caller may not summarize draws nothing.
 *
 * Beside Share it says only what Share does not (owner 2026-12-20: "Organization 2 fois et share, ça multiplie trop"):
 * for a person who manages the thread, Share's own icon is the padlock or the people, so a quiet `Private` or
 * `Organization` draws nothing and the chip comes back when people, guests, links or the internet reach the thread. A
 * member who may not manage it has no Share, so the chip names its reach for them.
 */

export const ReachChipMessage = UiSchema.TaggedEnum({
  Loaded: { summary: Schema.NullOr(ThreadSummary) },
  Pressed: {},
  Opened: { found: Schema.Boolean },
})
export type ReachChipMessage = typeof ReachChipMessage.Type

export class LoadReach extends Command.Service<LoadReach>()('multiplayer-reach-chip/Load', { args: {}, success: ReachChipMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''

      return () =>
        thread === ''
          ? Effect.succeed(ReachChipMessage.Loaded({ summary: null }))
          : client.invoke(multiplayerSummary, { thread }).pipe(
              Effect.map(summary => ReachChipMessage.Loaded({ summary })),
              // A guest, a thread the caller may not read, or multiplayer refused: the header has nothing to say.
              Effect.orElseSucceed(() => ReachChipMessage.Loaded({ summary: null })),
            )
    }),
  )
}

/** Share's own trigger, pressed: the chip opens the sheet the thread header already has instead of a second one. */
export class OpenShare extends Command.Service<OpenShare>()('multiplayer-reach-chip/OpenShare', {
  args: { thread: Schema.String },
  success: ReachChipMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ thread }: { readonly thread: string }) =>
      Effect.sync(() => {
        const trigger = typeof document === 'undefined' ? null : document.getElementById(`share-open-${thread}`)
        if (trigger instanceof HTMLElement) trigger.click()
        return ReachChipMessage.Opened({ found: trigger !== null })
      }),
    ),
  )
}

const icons = {
  private: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='5' y='11' width='14' height='10' rx='2'/%3E%3Cpath d='M8 11V7a4 4 0 0 1 8 0v4'/%3E%3C/svg%3E")`,
  people: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='9' cy='8' r='3'/%3E%3Cpath d='M3 20a6 6 0 0 1 12 0M16 5a3 3 0 0 1 0 6M21 20a6 6 0 0 0-4-5.6'/%3E%3C/svg%3E")`,
  internet: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18'/%3E%3C/svg%3E")`,
}

const styles = {
  private: css.class({ maskImage: icons.private }),
  people: css.class({ maskImage: icons.people }),
  internet: css.class({ maskImage: icons.internet }),
  label: css.class({ maxWidth: '220px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  // The one reach that leaves the machine reads in the warning ink, as GitHub marks a public repository.
  open: css.class({ color: 'warning-ink' }),
}

const Model = Schema.Struct({ thread: Schema.String, summary: Schema.NullOr(ThreadSummary), loaded: Schema.Boolean })

const Definition = Html.component({ name: 'MultiplayerReachChip', model: Model, message: ReachChipMessage, events: IslandEvents })

export const ReachChipNoDeps = Definition.make({
  init: $ => $.set({ thread: '', summary: null, loaded: false }).run(LoadReach.make()),
  update: {
    Loaded: ($, { summary }) => $.evolve({ summary, thread: summary?.thread ?? '', loaded: true }),
    Pressed: $ => ($.model.thread === '' ? $.evolve({}) : $.run(OpenShare.make({ thread: $.model.thread }))),
    Opened: $ => $.evolve({}),
  },
  view: (h, model) => {
    const summary = model.summary
    if (summary === null) return h.span.attr('data-multiplayer-reach', model.loaded ? 'none' : 'loading').attr('hidden', '')
    if (summary.manages === true && (summary.reach === 'private' || summary.reach === 'organization'))
      return h.span.attr('data-multiplayer-reach', 'quiet').attr('hidden', '')
    const icon = summary.reach === 'private' ? styles.private : summary.reach === 'internet' ? styles.internet : styles.people
    const tip = summary.detail === '' ? `${summary.line}. Open Share to change who can reach it.` : `${summary.detail}. Open Share to change it.`
    return h.button
      .attr('type', 'button')
      .attr('data-multiplayer-reach', summary.reach)
      .attr('aria-label', `Who can reach this thread: ${summary.line}. Open Share`)
      .attr('data-tip', tip)
      .attr('data-tip-side', 'bottom')
      .class(...(summary.reach === 'internet' ? [headerChip.chip, styles.open] : [headerChip.chip]))
      .on('click', ReachChipMessage.Pressed())
      .children(h.span.class(headerChip.icon, icon).attr('aria-hidden', 'true'), h.span.class(headerChip.label, styles.label).children(summary.line))
  },
})

export const ReachChip = ReachChipNoDeps.pipe(Component.provide([LoadReach.layer, OpenShare.layer], { local: true }))

export default { component: ReachChip, events: IslandEvents } satisfies IslandModule
