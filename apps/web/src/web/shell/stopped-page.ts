import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Cause } from 'effect'
import type * as AsyncResult from 'effect/reactivity/AsyncResult'

const screen = css.class({ maxWidth: '28rem', marginInline: 'auto', marginBlock: 6, paddingInline: 3, color: 'fg' })
const title = css.class({ fontSize: 'md', fontWeight: 'semibold', margin: 0 })
const said = css.class({ color: 'fg-muted', overflowWrap: 'anywhere' })

/**
 * What the page shows when the shell itself failed (`page-mount.ts`). Nothing is above the shell to draw something else, so
 * without this one failed command left an empty page for good. It needs no code from the server, and its way out is a plain
 * link to this same address (an empty `href`): a home-screen app has no reload button of its own. The shell follows plain
 * links to its own address without a load (`shell-subscriptions.ts`), and leaves one with a `target` to the browser.
 */
export const stoppedPage = (failure: AsyncResult.Failure<never, unknown>, h: Html.H<never>) =>
  h.section
    .attr('data-page-stopped', '')
    .attr('role', 'alert')
    .class(screen)
    .children(
      h.h1.class(title).children('The page stopped working'),
      h.p.class(said).children(String(Cause.squash(failure.cause))),
      h.a.attr('href', '').attr('target', '_self').class(buttonClasses.primarySm).children('Reload the page'),
    )
