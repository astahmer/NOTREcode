/**
 * The code behind a tab's extra looks (`tab-looks.ts`), once fetched: a chunk of its own, so the first load carries none
 * of it. Until it is there a tab takes its title's width and names no project; `model.loaded` holds `key` once it is, so
 * the strips draw again.
 */
export class TabLooksChunk {
  static readonly key = 'docklayout:tab-looks'
  static looks: typeof import('./tab-looks.ts').TabLooks | undefined
  static readonly fetch = () =>
    import('./tab-looks.ts').then(module => {
      TabLooksChunk.looks = module.TabLooks
    })
}
