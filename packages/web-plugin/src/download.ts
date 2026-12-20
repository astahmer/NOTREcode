import { Effect } from 'effect'

/**
 * Saving a file the server streams, through the browser's own download (VS Code's explorer Download…, GitHub's Download
 * raw file): the bytes go from the server to the browser's downloads over plain HTTP, never through the page's
 * connection, so a file of any size arrives with the browser's progress and its usual place on disk.
 */

/** Where every plugin byte stream lives on the app's origin (`contributeHttpStream`): the only links a page downloads this way. */
const pluginStreams = '/plugins/'

/**
 * Starts the download of `url`, a link on this page's origin under `/plugins/`, saved under the name its last segment
 * spells; `false` for any other link, which this never follows.
 */
export const startDownload = (url: string): Effect.Effect<boolean> =>
  Effect.sync(() => {
    if (!url.startsWith(pluginStreams)) return false
    const link = document.createElement('a')
    link.href = url
    link.download = ''
    link.rel = 'noopener'
    link.style.display = 'none'
    document.body.append(link)
    link.click()
    link.remove()
    return true
  })
