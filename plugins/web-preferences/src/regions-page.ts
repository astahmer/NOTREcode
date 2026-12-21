import { slotCatalog } from '@notrecode/runtime-contracts/ui'

/**
 * The page's regions as Settings › General › Page regions shows them (r85 forms round): one entry per arrangeable region,
 * named for a person and marked with the slot whose items fill it. This is the page's declaration of its own data, kept
 * in `web.regions`' own schema (`x-regions`), so the form, the CLI and an agent read the same thing.
 *
 * A region is listed when its slot takes items a person may arrange: the status bar, the thread header's groups, the
 * composer's rows. The shell's fixed parts (the rail, the drawer, the notices) are not arrangeable and stay out.
 */
const arranged: ReadonlyArray<readonly [slot: string, title: string]> = [
  ['statusbar.items', 'Status bar'],
  ['thread.header', 'Thread top bar'],
  ['thread.header.lead', 'Thread top bar · start'],
  ['thread.header.actions', 'Thread top bar · actions'],
  ['thread.body', 'Thread body'],
  ['thread.composer', 'Composer'],
  ['thread.composer.attachments', 'Composer · attachments'],
  ['thread.composer.start', 'Composer · start'],
  ['thread.composer.end', 'Composer · end'],
  ['thread.composer.dock', 'Composer · dock'],
  ['thread.composer.working', 'Composer · working'],
  ['thread.composer.meter', 'Composer · meter'],
]

/** Only the slots this build declares are listed: a slot renamed away cannot leave a region that arranges nothing. */
const known: ReadonlySet<string> = new Set(slotCatalog.map(entry => entry.name))

/**
 * The page's regions, as `web.regions`' `x-regions`: each region's own name and the slot whose items fill it. The items'
 * names are never copied here: the form reads them from the registry the shell draws from (`ui.contributions`), so a
 * plugin renaming an item shows its new name with no edit to this file, and an item nobody declares reads by its id.
 */
export const pageRegions: Readonly<Record<string, { readonly title: string; readonly slot: string }>> = Object.fromEntries(
  arranged.filter(([slot]) => known.has(slot)).map(([slot, title]) => [slot, { title, slot }]),
)
