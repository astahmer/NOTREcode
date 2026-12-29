import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { css } from '@notrecode/design/css'

const styles = {
  refreshIcon: css.class({ marginRight: 0.5 }),
}

export const RefreshButton = <M>(h: Html.H<M>, options: { readonly refreshing: boolean; readonly onPress: M }) =>
  h.button
    .attr('type', 'button')
    .class(buttonClasses.secondarySm)
    .attr('aria-busy', String(options.refreshing))
    .attr('data-pr-refresh', '')
    .on('click', options.onPress)
    .children(h.span.class(`${iconMasks.refresh} ${styles.refreshIcon}`).attr('aria-hidden', 'true'), options.refreshing ? 'Refreshing…' : 'Refresh')
