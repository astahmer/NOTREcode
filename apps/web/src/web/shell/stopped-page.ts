import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Cause } from 'effect'
import type * as AsyncResult from 'effect/reactivity/AsyncResult'

const screen = css.class({ maxWidth: '28rem', marginInline: 'auto', paddingInline: 3, color: 'fg', $raw: { marginBlock: '20vh' } })
const title = css.class({ fontSize: 'md', fontWeight: 'semibold', margin: 0 })
const said = css.class({ color: 'fg-muted', overflowWrap: 'anywhere' })

/**
 * What the page shows when the shell itself failed (`page-mount.ts`). Nothing is above the shell to draw something else, so
 * without this one failed command left an empty page for good. It needs no code from the server, and its way out is a plain
 * link to this same address: a home-screen app has no reload button of its own.
 */
export const stoppedPage = (failure: AsyncResult.Failure<never, unknown>, h: Html.H<never>) =>
  h.section
    .attr('data-page-stopped', '')
    .attr('role', 'alert')
    .class(screen)
    .children(
      h.h1.class(title).children('The page stopped working'),
      h.p.class(said).children(String(Cause.squash(failure.cause))),
      h.a
        .attr('href', globalThis.location.pathname + globalThis.location.search)
        .class(buttonClasses.primarySm)
        .children('Reload the page'),
    )
