/**
 * One line per view the shell itself registers, as the new tab's launcher shows it under the view's name. Its own
 * module, loaded with the launcher's list, so the first paint carries none of it. A plugin's view brings its own
 * `PanelKind.description`.
 */
export const viewDescriptions = new Map(
  Object.entries({
    thread: 'One agent’s work: its messages, runs and changes.',
    usage: 'Cost, tokens, requests and limits by model, account and project.',
    traces: 'Spans of turns, tool calls and operations, newest first.',
    threads: 'Every thread, searchable and grouped.',
    settings: 'This installation, its plugins and accounts.',
  }),
)
