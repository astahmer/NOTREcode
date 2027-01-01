import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'

/**
 * A project's mark, the same wherever a project is named (the thread list's group header, its Project filter and the
 * Add project picker's recent rows): the project's picture (`projects.list`'s `image`: set, or a logo or favicon found in its folder) when it has one, else a
 * two-letter badge tinted with a hue its name picks, as Linear tints a team's badge and Discord a server without an
 * icon. The hue is a hash of the name, so a project keeps its colour on every surface and every reload.
 */

/** Eight hues far enough apart to tell neighbours apart: orange, blue, amber, violet, teal, green, pink, cyan. */
const hues = [25, 255, 75, 300, 180, 145, 345, 215] as const

const hueOf = (name: string): number => {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) % 9973
  return hues[hash % hues.length] ?? hues[0]
}

/** The first two letters or digits of the name (`web-app` → `WE`), as the design's badges read. */
const initialsOf = (name: string): string =>
  name
    .replace(/[^\p{L}\p{N}]/gu, '')
    .slice(0, 2)
    .toUpperCase() || '?'

const styles = {
  mark: css.class({
    flex: 'none',
    display: 'inline-grid',
    placeItems: 'center',
    // Two wide letters (`MO`) are wider than the box: centred, they lose a hair on both sides instead of half the second.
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
  // The hue's own ink, pulled toward the text colour so it reads on both schemes; its wash stays faint.
  badge: css.class({
    $raw: {
      color: 'color-mix(in oklch, oklch(0.72 0.14 var(--project-hue)) 72%, var(--notre-color-fg))',
      backgroundColor: 'oklch(0.72 0.14 var(--project-hue) / 0.18)',
    },
  }),
  image: css.class({ display: 'block', width: '100%', height: '100%', objectFit: 'contain' }),
  // `web.projectBadge: folder`: a plain folder glyph in the badge's place, as t3code marks a project without an icon.
  // Its track stretches to the box: a centred track is as wide as its content, and the glyph's percent size then resolves to 0.
  folderBadge: css.class({
    '[data-project-badge="folder"] &': { placeContent: 'stretch', $raw: { color: 'var(--notre-color-fg-muted)', backgroundColor: 'transparent' } },
  }),
  initials: css.class({ '[data-project-badge="folder"] &': { display: 'none' } }),
  // The mask's own size and display are atomic classes too: the page attribute outranks them instead of racing them.
  folder: css.class({ 'html:not([data-project-badge="folder"]) &': { display: 'none' }, '[data-project-badge="folder"] &': { width: '85%', height: '85%' } }),
}

const sizeOf = (size: 'small' | 'large' | 'list' | undefined) =>
  size === undefined ? styles.regular : { small: styles.small, list: styles.list, large: styles.large }[size]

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
        .class(classes(styles.mark, sizeOf(input.size), styles.badge, styles.folderBadge))
        .attr('data-project-mark', 'badge')
        .attr('aria-hidden', 'true')
        .style({ '--project-hue': String(hueOf(input.name)) })
        .children(h.span.class(styles.initials).children(initialsOf(input.name)), h.span.class(classes(iconMasks.folder, styles.folder)))

export class ProjectMark {
  static readonly draw = draw
  static readonly hueOf = hueOf
  static readonly initialsOf = initialsOf
}
