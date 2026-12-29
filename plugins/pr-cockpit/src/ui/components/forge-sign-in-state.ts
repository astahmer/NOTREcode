import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import type { ForgeSignIn } from '../../domain/forge-sign-in.ts'
import { css } from '@notrecode/design/css'

const styles = {
  signIn: css.class({ display: 'flex', flexDirection: 'column', gap: 1, alignItems: 'center' }),
}

export interface ForgeSignInStateOptions<M> {
  readonly forges: ReadonlyArray<ForgeSignIn>
  readonly onRetry: M
}

export const ForgeSignInState = <M>(h: Html.H<M>, options: ForgeSignInStateOptions<M>) =>
  h.div
    .class(panelClasses.empty)
    .attr('data-pr-sign-in', '')
    .children(
      h.span.attr('aria-hidden', 'true').class(panelClasses.emptyIcon).children(h.span.class(iconMasks.pullRequest)),
      h.h2
        .class(panelClasses.emptyTitle)
        .children(options.forges.length === 1 && options.forges[0] !== undefined ? `Sign in to ${options.forges[0].forgeName}` : 'Sign in to your forges'),
      options.forges.map(forge =>
        h.div
          .key(forge.host)
          .class(styles.signIn)
          .children(
            h.p.class(panelClasses.emptyText).children(forge.message),
            h.p.class(panelClasses.emptyText).children(PanelParts.inlineCode(h, forge.hint)),
          ),
      ),
      h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', options.onRetry).children('Retry'),
    )
