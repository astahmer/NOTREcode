/**
 * The document an agent-made page is drawn in. The frame is a small document the server answers with a policy of its own:
 * an opaque origin, no network, and nothing of the app within reach. The page's text comes to it in one message, never in
 * its address, each time the frame says it is ready for it. The document itself is `page-frame-document.ts`, served only
 * by the app route.
 */

/** What a page an agent wrote may use, wherever it is drawn: what it carries itself, and nothing it would have to fetch. */
const contentPolicy = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:"

/** The one message the frame takes: the page's text, from the window that embeds it. */
const messageType = 'notre.page'
/** What the frame says once it listens, also after the browser loaded it again. */
const readyType = 'notre.page-ready'

export const PageFrame = {
  path: '/ui/frame/page',
  contentPolicy,
  securityPolicy: `sandbox allow-scripts; ${contentPolicy}; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'; trusted-types default`,
  messageType,
  readyType,
} as const
