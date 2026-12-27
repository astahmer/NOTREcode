import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { classes } from '@notrecode/web-plugin/design'
import { projectHueOf, projectInitialsOf, projectMarkClass } from '@notrecode/web-plugin/project-mark'

/**
 * A project's mark, the same wherever a project is named (the thread list's group header, its Project filter, the
 * Add project picker's recent rows and a thread tab in the strip): the project's picture (`projects.list`'s `image`: set, or a logo or favicon found in its folder) when it has one, else a
 * two-letter badge tinted with a hue its name picks, as Linear tints a team's badge and Discord a server without an
 * icon. The hue is a hash of the name, so a project keeps its colour on every surface and every reload; the box, its two
 * sizes and its wash are `@notrecode/web-plugin/project-mark`'s, so a tab's mark and a row's are one square.
 */

const styles = {
  mark: css.class({
    flex: 'none',
    display: 'inline-grid',
    placeItems: 'center',
    placeContent: 'center',
    overflow: 'hidden',
    borderRadius: 'sm',
    fontWeight: 'semibold',
    lineHeight: 'none',
  }),
  // Exclusive sizes: two classes that set one property resolve by sheet order, not by the order they are given in.
  regular: css.class({ width: '18px', height: '18px', fontSize: '2xs' }),
  // A row's line, beside its state glyph or under its title: a step smaller than a header's.
  small: css.class({ width: '16px', height: '16px', fontSize: '2xs' }),
  // The thread list's two-line row: the Projects page's picture at 36 px, a step smaller than a tile.
  list: css.class({ width: '36px', height: '36px', fontSize: 'md' }),
  // The picture sheet's before → after preview: the initials fill the plate the way a picture does.
  large: css.class({ width: '56px', height: '56px', fontSize: 'lg' }),
  image: css.class({ display: 'block', width: '100%', height: '100%', objectFit: 'contain' }),
}

const sizeOf = (size: 'small' | 'large' | 'list' | undefined) =>
  size === undefined ? styles.regular : { small: styles.small, list: styles.list, large: styles.large }[size]

const badgeClass = (size: 'small' | 'large' | 'list' | undefined) =>
  size === 'large' || size === 'list'
    ? classes(styles.mark, sizeOf(size), projectMarkClass.wash)
    : classes(projectMarkClass.box, projectMarkClass[size ?? 'regular'], projectMarkClass.wash)

/**
 * The mark for one project: `icon` is its data URL from `projects.list`'s `image`, `null` when it has none and `undefined` while
 * it is being read (the badge stands in until then, so the header never jumps from nothing to something).
 */
const draw = <M>(h: Html.H<M>, input: { readonly name: string; readonly icon: string | null | undefined; readonly size?: 'small' | 'large' | 'list' }) =>
  typeof input.icon === 'string'
    ? h.span
        .class(classes(styles.mark, sizeOf(input.size)))
        .attr('data-project-mark', 'icon')
        .attr('aria-hidden', 'true')
        .children(h.img.class(styles.image).attr('src', input.icon).attr('alt', '').attr('draggable', 'false'))
    : h.span
        .class(badgeClass(input.size))
        .attr('data-project-mark', 'badge')
        .attr('aria-hidden', 'true')
        .style({ '--project-hue': String(projectHueOf(input.name)) })
        .children(projectInitialsOf(input.name))

export class ProjectMark {
  static readonly draw = draw
  static readonly hueOf = projectHueOf
  static readonly initialsOf = projectInitialsOf
}
