import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { SessionSource, SourceStatus, sessionsEnable, sessionsIndex, sessionsSources } from '../contracts.ts'
import { Effect, Schema } from 'effect'
import { inlineError } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { switchControl } from '@notrecode/web-plugin/switch'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * Past sessions' sources as one compact toggle list (owner r17-img11), DSH's and Raycast's settings rows: a source per
 * line with what it holds and its switch, Index beside an enabled one. The switch is `sessions.enable`, the state the
 * archive reads; the per-source settings Schema (`sessions.sources`) is what this list draws, so the form under the
 * section leaves it out (`SettingsSection.draws`).
 */

export const SessionSourcesMessage = UiSchema.TaggedEnum({
  Loaded: { sources: Schema.Array(SourceStatus) },
  Toggled: { source: SessionSource, enabled: Schema.Boolean },
  ClickedIndex: { source: SessionSource },
  /** A switch or an index answered: the list reads again, so its counts are the archive's. */
  Changed: {},
  Failed: { message: Schema.String },
})

/** `sessions.sources`: every source, whether it is on, its directories and how many sessions it holds. */
export class LoadSources extends Command.Service<LoadSources>()('session-sources/LoadSources', {
  args: {},
  success: SessionSourcesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(sessionsSources, {}).pipe(
          Effect.match({
            onSuccess: answer => SessionSourcesMessage.Loaded({ sources: answer.sources }),
            onFailure: error => SessionSourcesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `sessions.enable`: turns one source on, or off and forgets what it indexed. */
export class EnableSource extends Command.Service<EnableSource>()('session-sources/EnableSource', {
  args: { source: SessionSource, enabled: Schema.Boolean },
  success: SessionSourcesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly source: SessionSource; readonly enabled: boolean }) =>
        client.invoke(sessionsEnable, input).pipe(
          Effect.match({
            onSuccess: () => SessionSourcesMessage.Changed(),
            onFailure: error => SessionSourcesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `sessions.index` for one source: only changed files are read again. */
export class IndexSource extends Command.Service<IndexSource>()('session-sources/IndexSource', {
  args: { source: SessionSource },
  success: SessionSourcesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly source: SessionSource }) =>
        client.invoke(sessionsIndex, input).pipe(
          Effect.match({
            onSuccess: () => SessionSourcesMessage.Changed(),
            onFailure: error => SessionSourcesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const sourceNames = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'opencode',
  pi: 'pi',
  dsh: 'DSH',
  notrecode: 'notrecode threads',
} satisfies Readonly<Record<SessionSource, string>>

/** `2026-11-26 18:02` in UTC: the same moment in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** What one source holds, in a line: its sessions and when it was last read, or that it is off. */
const factsOf = (status: SourceStatus): string => {
  if (!status.enabled) return 'Off'
  const sessions = TextKit.plural({ count: status.sessions, one: 'session' })
  return status.lastIndexedAt === null ? `${sessions} · never indexed` : `${sessions} · indexed ${moment(status.lastIndexedAt)}`
}

const styles = {
  list: css.class({ margin: 0, padding: 0, borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'md', listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    minHeight: '40px',
    paddingBlock: 0.5,
    paddingInline: 1.5,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  text: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0 }),
  name: css.class({ fontSize: 'md', fontWeight: 'medium' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  heading: css.class({ margin: 0, marginBottom: 1, fontSize: 'sm', fontWeight: 'medium', color: 'fg-muted' }),
}

const SessionSourcesModel = Schema.Struct({
  sources: Schema.NullOr(Schema.Array(SourceStatus)),
  /** The source whose switch or index is on its way: its controls wait for the answer. */
  busy: Schema.NullOr(SessionSource),
  error: Schema.String,
})

const SessionSourcesDef = Html.component({ name: 'SessionSources', model: SessionSourcesModel, message: SessionSourcesMessage })

const sourceRow = SessionSourcesDef.fragment((h, model: typeof SessionSourcesModel.Type, status: SourceStatus) =>
  h.li
    .key(status.source)
    .attr('data-session-source-row', status.source)
    .attr('data-enabled', String(status.enabled))
    .class(styles.row)
    .children(
      h.div
        .class(styles.text)
        .attr('data-tip', status.roots.join('\n'))
        .children(h.span.class(styles.name).children(sourceNames[status.source]), h.span.class(styles.facts).children(factsOf(status))),
      status.enabled
        ? Button(h, { props: { type: 'button', disabled: model.busy !== null }, onPress: SessionSourcesMessage.ClickedIndex({ source: status.source }) })
            .attr('data-source-index', status.source)
            .attr('aria-label', `Index ${sourceNames[status.source]} now`)
            .class(buttonClasses.secondarySm)
            .children(model.busy === status.source ? 'Indexing…' : 'Index')
        : [],
      switchControl(h, {
        id: `source-switch-${status.source}`,
        label: sourceNames[status.source],
        checked: status.enabled,
        onToggle: SessionSourcesMessage.Toggled({ source: status.source, enabled: !status.enabled }),
        disabled: model.busy !== null,
        showLabel: false,
      }).attr('data-source-switch', status.source),
    ),
)

export const SessionSourcesNoDeps = SessionSourcesDef.make({
  init: $ => $.set({ sources: null, busy: null, error: '' }).run(LoadSources.make()),
  update: {
    Loaded: ($, { sources }) => $.evolve({ sources, busy: null, error: '' }),
    Toggled: ($, { source, enabled }) => $.evolve({ busy: source, error: '' }).run(EnableSource.make({ source, enabled })),
    ClickedIndex: ($, { source }) => $.evolve({ busy: source, error: '' }).run(IndexSource.make({ source })),
    Changed: $ => $.run(LoadSources.make()),
    Failed: ($, { message }) => $.evolve({ busy: null, error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('data-session-sources', model.sources === null ? 'loading' : 'loaded')
      .attr('aria-labelledby', 'session-sources-heading')
      .children(
        h.h3.attr('id', 'session-sources-heading').class(styles.heading).children('Sources'),
        model.error === '' ? [] : h.p.attr('role', 'alert').class(inlineError).children(model.error),
        model.sources === null ? [] : h.ul.class(styles.list).children(...model.sources.map(status => sourceRow(h, model, status))),
      ),
})

/** The list with its Commands provided: it reads and writes through the page's connection. */
export const SessionSources = SessionSourcesNoDeps.pipe(Component.provide([LoadSources.layer, EnableSource.layer, IndexSource.layer]))
