import { css } from '@notrecode/design/css'
import type { Html } from '@effect/ui/html'

/**
 * What a page reached from another machine says when the installation cannot run a thread yet: the one required setup
 * step that is missing, why it matters, and the command that does it on the host, instead of a bare "finish setup"
 * (the owner's 2026-12-02 review). The steps are the host's own shell work, so the page names them and never runs them.
 * Drawn only on such a page.
 */

const styles = {
  card: css.class({
    display: 'grid',
    gap: 0.75,
    maxWidth: '560px',
    marginInline: 'auto',
    marginBottom: 2,
    padding: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
  }),
  title: css.class({ display: 'flex', alignItems: 'center', gap: 1, margin: 0, color: 'fg', fontSize: 'md', fontWeight: 'medium' }),
  // DESIGN.md: "needs you" is a diamond in `warning`, beside its words.
  mark: css.class({ flex: 'none', width: '8px', height: '8px', backgroundColor: 'warning', transform: 'rotate(45deg)' }),
  hint: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  command: css.class({
    display: 'inline-block',
    maxWidth: '100%',
    overflowX: 'auto',
    verticalAlign: 'bottom',
    whiteSpace: 'nowrap',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg',
  }),
}

export const setupNotice = <M>(h: Html.H<M>, props: { readonly title: string; readonly hint: string; readonly command: string }) =>
  h.div
    .class(styles.card)
    .attr('data-remote-setup', '')
    .attr('role', 'status')
    .children(
      h.p.class(styles.title).children(h.span.class(styles.mark).attr('aria-hidden', 'true'), props.title),
      h.p.class(styles.hint).children(props.hint),
      h.p.class(styles.hint).children('On the machine, run ', h.code.class(styles.command).children(props.command)),
    )
