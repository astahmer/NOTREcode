import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { scopedProject } from '@notrecode/web-plugin/scoped-project'
import { viewToneOf } from '@notrecode/web-plugin/view-tint'
import { Effect, Schema, Stream } from 'effect'
import { KnownProject, ScopeParts } from './parts.ts'

/**
 * The phone's project chip (views-and-projects VP11, VP12; the M1 mockup): in the strip over the phone's shown panel
 * (`shell.phone-lead`), the scoped project's mini bubble and its name, or All's bubble and All, one 44 px target; a press opens the
 * Search screen (`page.palette.open`), whose bubbles' row over the tiles changes it. A wide page draws none (its rail has the bubbles), and it draws
 * nothing while the page scopes no project. A project with a picture draws it in the mini bubble (VP17), its initials once
 * the picture fails to load.
 */

export const ChipMessage = UiSchema.TaggedEnum({
  LoadedProjects: { projects: Schema.Array(KnownProject) },
  /** `projects.list` failed: the chip names the folder instead. */
  ProjectsFailed: {},
  ScopeChanged: { project: Schema.NullOr(Schema.String) },
  Pressed: {},
  /** The project's picture failed to load: the mini bubble draws its initials. */
  BrokeImage: { path: Schema.String },
})

export class LoadChipProjects extends Command.Service<LoadChipProjects>()('bubblify/LoadChipProjects', {
  args: {},
  success: ChipMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        ScopeParts.readProjects.pipe(
          Effect.provideService(KernelClient, client),
          Effect.map(projects => ChipMessage.LoadedProjects({ projects })),
          Effect.catch(() => Effect.succeed(ChipMessage.ProjectsFailed())),
        )
    }),
  )
}

const ChipModel = Schema.Struct({
  projects: Schema.Array(KnownProject),
  scoped: Schema.NullOr(Schema.String),
  /** The projects whose picture failed to load. */
  broken: Schema.Array(Schema.String),
})

const styles = {
  // M1's chip: a 32 px plate with a 24 px bubble, in a 44 px target; only a phone shows it.
  chip: css.class({
    display: 'none',
    alignItems: 'center',
    gap: 1,
    boxSizing: 'border-box',
    flex: 'none',
    maxWidth: '180px',
    minHeight: '44px',
    paddingBlock: 0,
    paddingLeft: 0.5,
    paddingRight: 1.25,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'xs',
    fontWeight: 'medium',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    // The plate sits 12 px in so its 24 px bubble, 4 px inside it, starts on the 16 px gutter the thread header, the lists and the
    // Search screen start on (VP22).
    phone: { display: 'inline-flex', marginLeft: 1.5 },
  }),
  bubble: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '24px',
    height: '24px',
    borderRadius: 'md',
    fontSize: '2xs',
    fontWeight: 'semibold',
  }),
  // All's mini bubble: the rail's dark All plate, a stack glyph in it, since the name beside it says All.
  all: css.class({ backgroundColor: 'fg', color: 'bg' }),
  allGlyph: css.class({ width: '14px', height: '14px' }),
  // The project's picture fills the mini bubble with its corners, as the rail's bubble does.
  image: css.class({ display: 'block', width: '100%', height: '100%', objectFit: 'cover', borderRadius: 'md' }),
  name: css.class({ maxWidth: '120px' }),
}

const ChipDef = Html.component({ name: 'ProjectChip', model: ChipModel, message: ChipMessage, events: IslandEvents })

export const ChipNoDeps = ChipDef.make({
  init: $ => $.set({ projects: [], scoped: scopedProject.current() ?? null, broken: [] }).run(LoadChipProjects.make()),
  update: {
    LoadedProjects: ($, { projects }) => $.evolve({ projects, broken: [] }),
    BrokeImage: ($, { path }) => ($.model.broken.includes(path) ? $.evolve({}) : $.evolve({ broken: [...$.model.broken, path] })),
    ProjectsFailed: $ => $.evolve({}),
    ScopeChanged: ($, { project }) => $.evolve({ scoped: project }),
    Pressed: $ => $.emit(IslandEvents.RunCommand({ command: 'palette.open', input: {} })),
  },
  subscriptions: () => [Subscription.make('scope', scopedProject.changes.pipe(Stream.map(project => ChipMessage.ScopeChanged({ project: project ?? null }))))],
  view: (h, model) => {
    const scoped = model.scoped
    if (scoped === null) return h.span([])
    const all = scoped === ''
    const name = all ? 'All' : ScopeParts.nameOf(model.projects, scoped)
    const image = all || model.broken.includes(scoped) ? null : (model.projects.find(project => project.path === scoped)?.image ?? null)
    const face =
      image === null
        ? ScopeParts.initialsOf(name)
        : h.img
            .attr('src', image)
            .attr('alt', '')
            .attr('data-part', 'chip-image')
            .class(styles.image)
            .on('error', ChipMessage.BrokeImage({ path: scoped }))
    return h.button
      .attr('type', 'button')
      .attr('data-scope-chip', scoped)
      .attr('aria-label', `Project: ${all ? 'All projects' : name}. Open the menu`)
      .attr('aria-haspopup', 'dialog')
      .class(styles.chip)
      .on('click', ChipMessage.Pressed())
      .children(
        h.span
          .class(classes(styles.bubble, all ? styles.all : viewToneOf(scoped).solid))
          .attr('data-part', 'chip-bubble')
          .attr('aria-hidden', 'true')
          .children(all ? h.span.class(classes(styles.allGlyph, iconMasks.layers)) : face),
        // M1: the mini bubble, then the project's name, or All (VP12).
        h.span.class(classes(truncate, styles.name)).attr('data-part', 'chip-name').children(name),
      )
  },
})

export const ProjectChip = ChipNoDeps.pipe(Component.provide([LoadChipProjects.layer]))

export default { component: ProjectChip, events: IslandEvents } satisfies IslandModule
