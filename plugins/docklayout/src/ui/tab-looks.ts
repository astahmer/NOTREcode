import type { Group, Panel } from '@notrecode/runtime-contracts/layout'
import { css } from '@notrecode/design'
import { classes } from '@notrecode/web-plugin/design'
import { projectHueOf, projectInitialsOf, projectMarkClass } from '@notrecode/web-plugin/project-mark'
import type { LayoutModel } from './model.ts'
import { TabFit } from './tab-fit.ts'
import type { LayoutChild, LayoutH } from './view.ts'

/**
 * What a strip's tabs show beyond their title: the widths of a crowded adaptive strip (`tab-fit.ts`) and a tab's project
 * before its title (`web.tabProject`). A lazy chunk (`tab-looks-chunk.ts`): the first frame draws tabs without it.
 */

/**
 * What a tab's project takes before its title (`web.tabProject`): at most three tenths of the tab, cut with an ellipsis,
 * and shrinking with it. A folder name is not the tab's subject, and an uncut one as long as the tab left the title
 * nothing: capped and shrinking, the title keeps the larger part of the room they share.
 *
 * Under 150 px of tab there is no larger part to keep — at the strip's 104 px floor a prefix left the title a stub, and
 * both read as `not… T…` — so the prefix steps out and the title takes the whole room. The tab is the query container
 * (`fixedTabStyle` in `view.ts`, and a tab the fitter gave a width to: `tab-fit.ts`), so this follows the width on screen
 * without a measurement in code.
 */
const projectStyle = {
  // It keeps its share of the tab and never shrinks: shrinking it with the title took it to two letters at 180 px,
  // where the title had room to spare.
  flex: '0 0 auto',
  maxWidth: '30%',
  minWidth: '0px',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
} as const

const styles = {
  /**
   * A tab's project before its title (`web.tabProject`): quieter than the title, and cut where it meets it. Under 150 px
   * of tab it steps out entirely, which is the tab's own width asking (the tab is the container: `fixedTabStyle`, or the
   * width `tab-fit.ts` wrote), so the title has the whole room at the strip's floor.
   */
  project: css.class({ color: 'fg-subtle', fontSize: 'xs', '@container (width < 150px)': { display: 'none' } }),
  /**
   * Where a project's mark before a title (`web.tabProject: icon`) sits: the square itself is the thread list's, from
   * `@notrecode/web-plugin/project-mark`, so a tab and a row wear one mark. Only its leaving is a tab's own — under 150 px
   * of tab it steps out with the folder name, and the title takes the whole room.
   */
  mark: css.class({ '@container (width < 150px)': { display: 'none' } }),
  /** The prefix's `·`, which never shrinks: inside the shortened name it went with the letters it was cut with. */
  dot: css.class({
    color: 'fg-subtle',
    fontSize: 'xs',
    flex: 'none',
    '@container (width < 150px)': { display: 'none' },
  }),
  /**
   * A tab’s close button, which lies over the end of its title instead of standing beside it: the
   * title keeps the room the button would take, and the button covers its last letters while it shows (hover, the tab's
   * keyboard focus, the shown tab). That cover is the point, so it writes its own look rather than joining
   * `iconButtonBase` (`view.ts`): the base fills with `transparent` and washes with `bg-hover`, both of which let the letters through
   * (an atomic pane also keeps one background of two), and the tab's own colour is a wash too — inheriting it under the
   * pointer showed the title's letters through the cross in the twelve-tab picture. Its fill is `bg`, the tab's own
   * colour when it is shown, and an opaque step up under the pointer. It is centred without a `transform`, since the
   * base's `:active` scales to `0.96` and would drop it by half its height under a finger — its box stays where the
   * person aimed. Its box stops 2 px short of the tab's top and bottom: the shown tab's focus line is the tab's own
   * first 2 px, and a button over it cut the accent line in two.
   */
  close: css.class({
    position: 'absolute',
    top: '2px',
    bottom: '2px',
    right: '6px',
    marginBlock: 'auto',
    width: '24px',
    height: '24px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'sm',
    lineHeight: 'none',
    cursor: 'pointer',
    opacity: 0,
    transitionProperty: 'background-color, color, opacity',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    _hover: { backgroundColor: 'bg-muted', color: 'fg' },
    '&:active': { backgroundColor: 'bg-muted', color: 'fg' },
    '&:focus-visible': { opacity: 1 },
    // A finger's target is the tab's whole 44 px less the 2 px either side the box keeps clear of.
    touch: { opacity: 1, width: '40px', height: '40px' },
    phone: { width: '40px', height: '40px' },
  }),
}

/** The host's read of a tab's project (`LayoutViewInputs.tabProject`). */
type ProjectOf = ((panel: Panel) => string | undefined) | undefined

/**
 * The project a tab names before its title (`web.tabProject`): none unless the strip's tabs come from more than one
 * project, since one project's tabs all carry the same word and a person compares nothing there.
 */
const projectOf = (model: LayoutModel, group: Group, panel: Panel, read: ProjectOf): string | undefined => {
  if (model.tabLook.project === 'off') return undefined
  const name = read?.(panel)
  if (name === undefined || name === '') return undefined
  const projects = new Set(
    group.panels.flatMap(id => {
      const each = model.layout.panels[id]
      const project = each === undefined ? undefined : read?.(each)
      return project === undefined || project === '' ? [] : [project]
    }),
  )
  return projects.size > 1 ? name : undefined
}

/**
 * What a tab shows of its project: its mark (the square the thread list's rows wear), its first two letters, or its folder
 * name cut where it meets the title — and the dot as a span of its own, outside that cut, so `notrec… ·` still reads.
 */
const prefix = <M>(h: LayoutH<M>, show: LayoutModel['tabLook']['project'], panel: string, project: string): ReadonlyArray<LayoutChild<M>> => {
  const name = h.span.attr('data-wb-tab-project', panel)
  if (show === 'icon')
    return [
      name
        .class(classes(projectMarkClass.box, projectMarkClass.small, projectMarkClass.wash, styles.mark))
        .attr('data-wb-tab-project-mark', panel)
        .style({ '--project-hue': String(projectHueOf(project)) })
        .children(projectInitialsOf(project)),
    ]
  if (show === 'short') return [name.class(styles.project).children(projectInitialsOf(project))]
  return [name.class(styles.project).style(projectStyle).children(project), h.span.class(styles.dot).attr('data-wb-tab-project-dot', panel).children('·')]
}

/** A tab's close button; `view.ts` gives it its glyph and what its presses do. */
const close = <M>(h: LayoutH<M>, panel: string, title: string) =>
  h.button.attr('type', 'button').class(styles.close).attr('data-wb-close', panel).attr('tabindex', '-1').attr('aria-label', `Close ${title}`)

/** What `view.ts` draws with once the chunk is there, and the fitter the page starts then. */
export class TabLooks {
  static readonly start = TabFit.start
  static readonly close = close
  static readonly project = projectOf
  /** Whether a tab shows only a mark or two letters of its project: the hovercard is then where its name reads. */
  static readonly markOnly = (model: LayoutModel) => model.tabLook.project === 'icon' || model.tabLook.project === 'short'
  static readonly prefix = prefix
}
