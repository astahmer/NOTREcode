import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { describeError } from '@notrecode/web-plugin/errors'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect, Schema } from 'effect'
import { ChangeNote, IncomingRevision, installationUpdates, NoteCursor, pluginsWhatsNew, pluginsWhatsNewAck } from '../contracts.ts'

/**
 * The What's new panel (Discover G): the change notes of the plugins this installation runs (`plugins.whatsNew`), each
 * one a release's changes in its author's words, and "Mark read" (`plugins.whatsNewAck`) for a person who has read them.
 *
 * The notes are authored under `docs/catalog/changes`, not derived from what a boot loaded, and reading is once per
 * plugin: the panel asks when it is drawn and stores nothing itself — the cursor lives in the installation's home, so a
 * restart, the CLI's `notre plugins whats-new` and an agent's `plugins.whatsNew` all see the same position.
 */

export const WhatsNewMessage = UiSchema.TaggedEnum({
  Reported: { notes: Schema.Array(ChangeNote), read: Schema.Array(NoteCursor) },
  ClickedMarkRead: { version: Schema.String },
  ClickedMarkAll: {},
  Marked: { notes: Schema.Array(ChangeNote), read: Schema.Array(NoteCursor) },
  Failed: { message: Schema.String },
  UpdateReported: { behind: Schema.Int, incoming: Schema.Array(IncomingRevision) },
  ClickedUpdate: {},
})

/** `plugins.whatsNew`: what changed in the plugins here, in their own words, that this person has not read. */
export class LoadUnread extends Command.Service<LoadUnread>()('whats-new-island/LoadUnread', {
  args: {},
  success: WhatsNewMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(pluginsWhatsNew, {}).pipe(
          Effect.match({
            onSuccess: report => WhatsNewMessage.Reported({ notes: report.notes, read: report.read }),
            onFailure: error => WhatsNewMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * `installation.updates`: the revisions the Update chip counts, read without fetching. A read that fails shows nothing
 * here: the chip and the Update panel own that error.
 */
export class LoadUpdate extends Command.Service<LoadUpdate>()('whats-new-island/LoadUpdate', {
  args: {},
  success: WhatsNewMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(installationUpdates, {}).pipe(
          Effect.match({
            onSuccess: status => WhatsNewMessage.UpdateReported({ behind: status.behind, incoming: status.incoming }),
            onFailure: () => WhatsNewMessage.UpdateReported({ behind: 0, incoming: [] }),
          }),
        )
    }),
  )
}

/** `plugins.whatsNewAck`: only a person's press moves the cursor, and the answer is the state after the write. */
export class Ack extends Command.Service<Ack>()('whats-new-island/Ack', {
  args: { through: Schema.String },
  success: WhatsNewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ through }: { readonly through: string }) =>
        client.invoke(pluginsWhatsNewAck, { through }).pipe(
          Effect.match({
            onSuccess: report => WhatsNewMessage.Marked({ notes: report.notes, read: report.read }),
            onFailure: error => WhatsNewMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  list: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 2 }),
  note: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    // A side dock is 240 px of page: the border and the inset give the note its lines back (dock-fit, PP9).
    paneTight: { paddingInline: 1 },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }),
  title: css.class({ margin: 0, fontWeight: 'medium', fontSize: 'md', overflowWrap: 'anywhere' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  // A sidebar-wide pane gives the text the bullets' indent: a change line kept at 18 ch reads as a column of words.
  lines: css.class({
    margin: 0,
    paddingLeft: 2,
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    fontSize: 'sm',
    overflowWrap: 'anywhere',
    paneNarrow: { paddingLeft: 0, listStyle: 'none', gap: 1 },
  }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  block: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
}

const WhatsNewModel = Schema.Struct({
  notes: Schema.Array(ChangeNote),
  /** Where reading stands, per plugin that ships notes; shown so a person can see there is nothing else waiting. */
  read: Schema.Array(NoteCursor),
  /** The version the press is acknowledging; `''` when nothing is being marked. */
  marking: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
  /** Revisions the checkout is behind its remote branch, as last fetched (what the Update chip counts). */
  behind: Schema.Int,
  incoming: Schema.Array(IncomingRevision),
})

type WhatsNewModel = typeof WhatsNewModel.Type
type Note = typeof ChangeNote.Type
type Cursor = typeof NoteCursor.Type

const WhatsNewDef = Html.component({ name: 'WhatsNew', model: WhatsNewModel, message: WhatsNewMessage, events: IslandEvents })

/** One release: its plugin and version, the day it was written, its changes, and the press that marks it read. */
const noteView = WhatsNewDef.fragment((h, model: WhatsNewModel, note: Note) =>
  h.article
    .key(`${note.plugin}@${note.version}`)
    .class(styles.note)
    .attr('data-note', `${note.plugin}@${note.version}`)
    .children(
      h.div
        .class(styles.head)
        .children(
          h.h3.class(styles.title).children(`${note.plugin} ${note.version}`),
          h.span.class(styles.facts).attr('data-note-date', note.date).children(note.date),
        ),
      h.ul.class(styles.lines).children(...note.lines.map(line => h.li.children(line))),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: WhatsNewMessage.ClickedMarkRead({ version: note.version }) })
          .attr('data-note-action', 'read')
          .class(buttonClasses.secondarySm)
          .children('Mark read'),
      ),
    ),
)

/** Where reading stands: one line per plugin that ships notes, so "nothing new" is a statement, not a blank panel. */
const cursorView = WhatsNewDef.fragment((h, _model: WhatsNewModel, cursor: Cursor) =>
  h.li.attr('data-cursor', cursor.plugin).children(`${cursor.plugin}: ${cursor.through === null ? 'never read' : `read through ${cursor.through}`}`),
)

/**
 * What a revision tells a person: its `Changelog:` line, or its subject when it wrote none (as `workstream.changelog`
 * does); `Changelog: none` decided there is nothing to tell.
 */
const changeOf = (revision: IncomingRevision): string | undefined =>
  revision.changelog === undefined ? revision.subject : revision.changelog.toLowerCase() === 'none' ? undefined : revision.changelog

/** The update waiting: what its revisions change, and the press that opens Update NOTREcode to take it. */
const updateView = WhatsNewDef.fragment((h, model: WhatsNewModel) => {
  const changes = model.incoming.flatMap(revision => {
    const change = changeOf(revision)
    return change === undefined ? [] : [{ revision, change }]
  })
  return h.div
    .attr('id', 'whats-new-update')
    .class(styles.note)
    .children(
      h.div.class(styles.head).children(h.h3.class(styles.title).children(TextKit.plural({ count: model.behind, one: 'new revision' }))),
      changes.length === 0
        ? []
        : h.ul
            .class(styles.lines)
            .children(...changes.map(({ revision, change }) => h.li.key(revision.commit).attr('data-update-change', revision.short).children(change))),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button' }, onPress: WhatsNewMessage.ClickedUpdate() })
          .attr('data-action', 'open-update')
          .class(buttonClasses.primarySm)
          .children('Update NOTREcode'),
      ),
    )
})

/** The unread notes, with the single press that reads through all of them. */
const notesView = WhatsNewDef.fragment((h, model: WhatsNewModel) =>
  h.div.class(styles.block).children(
    h.div.class(`${styles.actions} ${phoneTargets}`).children(
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: WhatsNewMessage.ClickedMarkAll() })
        .attr('data-action', 'mark-all')
        .class(buttonClasses.primarySm)
        .children('Mark all read'),
    ),
    h.ul
      .attr('id', 'whats-new-notes')
      .class(styles.list)
      .children(...model.notes.map(note => noteView(h, model, note))),
  ),
)

export const WhatsNewNoDeps = WhatsNewDef.make({
  init: $ =>
    $.set({ notes: [], read: [], marking: '', notice: '', error: '', busy: false, behind: 0, incoming: [] }).run(LoadUnread.make()).run(LoadUpdate.make()),
  update: {
    Reported: ($, { notes, read }) => $.evolve({ notes, read, marking: '', busy: false, error: '' }),
    ClickedMarkRead: ($, { version }) => $.evolve({ busy: true, marking: version, notice: '', error: '' }).run(Ack.make({ through: version })),
    // Newest first, so the first note's release is what "mark all" reads through.
    ClickedMarkAll: $ =>
      $.model.notes.length === 0
        ? $.evolve({ notice: '' })
        : $.evolve({ busy: true, marking: $.model.notes[0]?.version ?? '', notice: '', error: '' }).run(Ack.make({ through: $.model.notes[0]?.version ?? '' })),
    Marked: ($, { notes, read }) =>
      $.evolve({
        notes,
        read,
        busy: false,
        notice: $.model.marking === '' ? 'Marked read.' : `Marked read through ${$.model.marking}.`,
        marking: '',
      }),
    Failed: ($, { message }) => $.evolve({ busy: false, marking: '', error: message }),
    UpdateReported: ($, { behind, incoming }) => $.evolve({ behind, incoming }),
    ClickedUpdate: $ => $.emit(IslandEvents.OpenPanel({ kind: 'notrecode-update', params: {} })),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'whats-new-panel')
      .attr('data-panel-page', '')
      .attr('aria-busy', String(model.busy))
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, { title: 'What’s new', subtitle: 'Change notes of the plugins here, until you mark them read.' }),
        model.behind === 0 ? [] : updateView(h, model),
        model.error === '' ? h.p.attr('id', 'whats-new-error') : PanelParts.error(h, { message: model.error, id: 'whats-new-error' }),
        model.notice === '' ? [] : h.p.attr('id', 'whats-new-notice').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        model.notes.length === 0
          ? // A failed read knows nothing: the alert says why, and no empty state claims the notes are read.
            model.error === '' && model.behind === 0
            ? h.div
                .attr('id', 'whats-new-empty')
                .children(PanelParts.empty(h, { icon: panelIcons.check, title: 'Nothing new', text: 'Every change note of the plugins here is read.' }))
            : []
          : notesView(h, model),
        model.read.length === 0
          ? []
          : h.ul
              .attr('id', 'whats-new-read')
              .attr('aria-label', 'Where reading stands')
              .class(settingsNote)
              .children(...model.read.map(cursor => cursorView(h, model, cursor))),
      ),
})

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const WhatsNewEvents = IslandEvents

/** What's new on Effect UI: its Commands read and acknowledge through the page's connection. */
export const WhatsNew = WhatsNewNoDeps.pipe(Component.provide([LoadUnread.layer, LoadUpdate.layer, Ack.layer]))

export default { component: WhatsNew, events: WhatsNewEvents } satisfies IslandModule
