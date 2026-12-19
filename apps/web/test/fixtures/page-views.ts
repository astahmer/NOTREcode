import { agentReads } from '@notrecode/web-plugin/agent-reads'
import { agentReadViews } from '../../src/web/shell/agent-reads.ts'
import { providePageViews as provideThreadPanelViews } from '../../src/web/shell/page-views.ts'
import { provideAttachmentReads } from '../../src/web/shell/attachment-reads.ts'
import { provideFleetLink } from '../../src/web/shell/fleet-link.ts'

/**
 * The page's views of the plugins that depend on `threads` (`@notrecode/web-plugin/{fleet-link,agent-reads,attachment-reads}`
 * and the panel's own, `shell/page-views.ts`), named as the page names them at boot: a test that runs the thread panel's
 * commands without booting the shell, or that calls an attachment read directly, fills them here first.
 */
export const providePageViews = (): void => {
  provideFleetLink()
  agentReads.provide(agentReadViews)
  provideAttachmentReads()
  provideThreadPanelViews()
}
