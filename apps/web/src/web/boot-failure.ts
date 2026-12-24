/**
 * The screen a page shows when its boot threw, instead of a blank tab: the first thing first-time users hit was a page
 * that threw `crypto.subtle is unavailable` over plain HTTP on a tailnet address and painted nothing, with no hint that
 * the origin was the problem. The wording lives here, apart from the DOM, so the guidance is testable.
 */

export interface BootFailureView {
  readonly title: string
  readonly message: string
  /** Commands to run, in order: the way to a context the page can work in. */
  readonly steps: ReadonlyArray<string>
  readonly hint: string
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * What to show: with a secure context the page failed for its own reason (a bug, a stale build), so it names the reload
 * and the serve command. Without one, it names the two ways out a person can run from this machine: serve the same
 * server over HTTPS with `tailscale serve`, or tunnel it to loopback, which is a secure context.
 */
export const bootFailureView = (input: { readonly error: unknown; readonly secureContext: boolean; readonly origin: string }): BootFailureView => {
  const message = messageOf(input.error)
  let port = '7340'
  try {
    const parsed = new URL(input.origin)
    if (parsed.port !== '') port = parsed.port
  } catch {
    // An opaque origin (an `about:` page, a broken link): the default port is the only thing to offer.
  }
  if (input.secureContext) {
    return {
      title: 'This page could not start',
      message,
      steps: ['Reload the page.', `If it keeps failing, run \`notre serve --port ${port}\` again and open the link it prints.`],
      hint: 'The error above is what stopped it; the server log has the rest.',
    }
  }
  return {
    title: 'This page needs a secure origin',
    message,
    steps: [
      `Run this server over HTTPS: \`tailscale serve --bg ${port}\`, then open the https:// link it prints.`,
      `Or tunnel it to loopback: \`ssh -N -L ${port}:127.0.0.1:${port} <user>@<this host>\`, then open http://127.0.0.1:${port}.`,
      'Then run `notre web login` and open the new link.',
    ],
    hint: 'A browser only exposes the APIs this page needs (WebCrypto, the clipboard, service workers) on https, localhost or a tailnet HTTPS origin; plain HTTP on a LAN address has none of them.',
  }
}

/** Replaces the empty `#app` with the failure as readable text: no framework, so a boot failure cannot fail to render. */
export const showBootFailure = (container: HTMLElement, view: BootFailureView): void => {
  const section = document.createElement('section')
  section.setAttribute('id', 'boot-failure')
  const title = document.createElement('h1')
  title.textContent = view.title
  const message = document.createElement('p')
  message.textContent = view.message
  const list = document.createElement('ol')
  for (const step of view.steps) {
    const item = document.createElement('li')
    item.textContent = step
    list.append(item)
  }
  const hint = document.createElement('p')
  hint.textContent = view.hint
  // A home-screen app has no reload button of its own.
  const reload = document.createElement('a')
  reload.setAttribute('href', globalThis.location.pathname + globalThis.location.search)
  reload.textContent = 'Reload the page'
  section.append(title, message, list, hint, reload)
  container.replaceChildren(section)
}
