/**
 * The draft a scene types and the file it names: the drawer asks which file `billing/totals.ts` means. The sandbox island
 * (`apps/web/sandbox/islands.ts`) types `text` into the composer and answers `fs.mentions` with `file`, so both come from here.
 * It lives outside `ui/` so that no `./ui/*` export turns it into a page island (`@notrecode/draft-names/scene-draft`).
 */
export const sceneDraft = {
  text: 'look at billing/totals.ts',
  file: 'billing/totals.ts',
}
