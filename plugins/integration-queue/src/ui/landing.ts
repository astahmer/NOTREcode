import { Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Schema, Stream } from 'effect'
import { Queue } from './queue.ts'
import { LandingFleet, landingPin } from './landing-fleet.ts'

/**
 * The Landing queue panel: one panel over the two landing sources — the thread workspaces this installation queues
 * (`integrations.*` / `ui/queue`) and the fleet queue the lead's consumer drains from its ledger (`landing.*` /
 * `ui/landing-fleet`). All (the default) draws both as one list of lines in the same Now / Next / Needs attention /
 * Recent sections; Threads keeps the workspace queue's full controls (reorder, cancel), Fleet the fleet's lines alone.
 * The filter is the panel's own URL state (`section=all|threads|fleet`), so a link lands on the same view and two panels
 * of the kind keep independent filters. The old Fleet panel id (`integration-queue-fleet`) is an alias of this kind in
 * `ui-metadata.ts`, so saved layouts and links still open.
 */

/** The source filter in this panel's URL state (`p.integration-queue.<panel>.section`). */
const landingPanelUrl = PanelUrl.make({
  plugin: 'integration-queue',
  fields: { section: Schema.String },
  defaults: { section: 'all' },
})

type Section = 'all' | 'threads' | 'fleet'

const sectionOf = (value: string): Section => (value === 'threads' || value === 'fleet' ? value : 'all')

const LandingPanelMessage = UiSchema.TaggedEnum({
  /** The source the address bar names: `all`, `threads` or `fleet`. */
  ReadUrl: { section: Schema.String },
  Picked: { section: Schema.String },
  /** A child list asked the page to run a command (open an owner thread): the panel passes it up. */
  RanCommand: { command: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) },
  /** Any other upward event of a child: this filter bar owns none. */
  Noop: {},
})

const Model = Schema.Struct({ section: Schema.String })
type Model = typeof Model.Type

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', width: '100%', minWidth: 0, boxSizing: 'border-box' }),
  /**
   * The source filter, pinned at the panel's top: the tabs stay put while the lines scroll, and the section head under
   * them (`landingPin`, which the list reads for its own `top`) never shows a row through.
   */
  bar: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 2,
    display: 'flex',
    alignItems: 'center',
    width: '100%',
    maxWidth: '880px',
    minWidth: 0,
    minHeight: landingPin.bar,
    marginInline: 'auto',
    paddingTop: 1.5,
    paddingBottom: 0.5,
    paddingInline: 3,
    boxSizing: 'border-box',
    backgroundColor: 'bg',
    // A side dock paints the sidebar's surface, so a bar stuck there wears it too, as the page's own header does.
    '[data-wb-dock] &': { backgroundColor: 'bg-sidebar' },
    paneNarrow: { paddingInline: 1.5 },
    phone: { paddingInline: 1.5, minHeight: landingPin.touchBar },
    touch: { minHeight: landingPin.touchBar },
  }),
  view: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
}

const Def = Html.component({ name: 'LandingPanel', model: Model, message: LandingPanelMessage, events: IslandEvents })

const LandingPanelNoDeps = Def.make({
  init: $ => $.set({ section: 'all' }).run(landingPanelUrl.load(values => LandingPanelMessage.ReadUrl({ section: values.section }))),
  update: {
    ReadUrl: ($, { section }) => $.evolve({ section: sectionOf(section) }),
    Picked: ($, { section }) => $.evolve({ section }).run(landingPanelUrl.save({ section })),
    RanCommand: ($, { command, input }) => $.emit(IslandEvents.RunCommand({ command, input })),
    Noop: $ => $,
  },
  subscriptions: () => [
    Subscription.make('landingUrl', landingPanelUrl.changes.pipe(Stream.map(values => LandingPanelMessage.ReadUrl({ section: values.section })))),
  ],
  view: (h, model) => {
    const section = sectionOf(model.section)
    const forward = (event: IslandEvents) =>
      event._tag === 'RunCommand' ? LandingPanelMessage.RanCommand({ command: event.command, input: event.input }) : LandingPanelMessage.Noop()
    return h.div
      .attr('data-landing-panel', '')
      .class(styles.root)
      .children(
        h.div.class(styles.bar).children(
          PanelParts.segmented(h, {
            label: 'Landing queue source',
            options: [
              { value: 'all', label: 'All' },
              { value: 'threads', label: 'Threads' },
              { value: 'fleet', label: 'Fleet' },
            ],
            value: section,
            marker: 'data-landing-section',
            onPick: value => LandingPanelMessage.Picked({ section: value }),
          }),
        ),
        h.div
          .class(styles.view)
          .attr('data-landing-view', section)
          .children(
            section === 'threads'
              ? Queue(h, { key: 'threads', props: {}, onEmit: forward })
              : LandingFleet(h, { key: section, props: { source: section }, onEmit: forward }),
          ),
      )
  },
})

/** The one Landing panel island; its two child components provide their own commands and read the page connection. */
const LandingPanel = LandingPanelNoDeps.pipe(Component.provide([], { local: true }))

export default { component: LandingPanel, events: IslandEvents } satisfies IslandModule
