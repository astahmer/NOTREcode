/** A program by absolute path (or as `BROWSER` names it) and its arguments, never a shell line. */
interface BrowserCommand {
  readonly command: string
  readonly args: ReadonlyArray<string>
}

/**
 * The command that opens `url` in the person's default browser: `BROWSER` when set (`none`: nothing opens), else the
 * platform's own opener. `notre serve --open` and a link pressed in the installed app share it. On Windows it is the URL
 * handler itself and not `cmd /c start`, which would read an `&` in an address as a second command.
 */
export const browserCommand = (options: {
  readonly url: string
  readonly platform: string
  readonly browser: string | undefined
}): BrowserCommand | undefined => {
  if (options.browser !== undefined && options.browser !== '') return options.browser === 'none' ? undefined : { command: options.browser, args: [options.url] }
  if (options.platform === 'darwin') return { command: '/usr/bin/open', args: [options.url] }
  if (options.platform === 'win32') return { command: 'C:\\Windows\\System32\\rundll32.exe', args: ['url.dll,FileProtocolHandler', options.url] }
  return { command: '/usr/bin/xdg-open', args: [options.url] }
}
