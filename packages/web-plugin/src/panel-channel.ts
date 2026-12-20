import { makePageChannel, type PageChannel } from '@notrecode/web-plugin/shell-channel'

/**
 * The facts a part of the shell root publishes for the child component it draws, one channel per panel: two thread tabs
 * each draw their own composer, so a single page channel (`shell-channel.ts`) would hand one tab the other's draft. A
 * child is made once with its props (`shell/children.ts` keeps one per entry and params), so a fact the part changes
 * later arrives here instead of through a new child, which would throw away the component's caret and focus
 * (`plans/30-effect-ui.md`, phase 3).
 */
export interface PanelChannels<A> {
  /** The channel of one panel, made on first use with the empty facts. */
  readonly of: (panel: string) => PageChannel<A>
}

export const makePanelChannels = <A>(options: { readonly empty: A; readonly same: (left: A, right: A) => boolean }): PanelChannels<A> => {
  const channels = new Map<string, PageChannel<A>>()
  return {
    of: panel => {
      const known = channels.get(panel)
      if (known !== undefined) return known
      const made = makePageChannel(options.empty, options.same)
      channels.set(panel, made)
      return made
    },
  }
}
