/**
 * How an agent reads back what its summary or brief left out: the one wording every prompt uses. It states the way and
 * its limit and orders nothing: agents ordered to search first did no better in the trial of 2026-12-24 (37
 * of 40 answers right, 38 with a plain line).
 */
export const historyHint = (threadId: string, options: { readonly codeMode?: boolean } = {}): string =>
  options.codeMode === true
    ? `Details left out here are still in this thread (${threadId}): inside a program, \`tools.threads.search({ thread: "${threadId}", query: "a few distinctive words" })\` finds the message and \`tools.messages.list({ thread: "${threadId}", around: its id, limit: 4, view: "text" })\` opens it. Tool calls and their output are found too when no message holds the words (the search's \`outputs\`; limit: 1 without \`view\` opens one whole).`
    : `Details left out here are still in this thread (${threadId}): \`threads_search\` { thread, query: a few distinctive words } finds the message, \`messages_list\` { thread, around: its id, limit: 4, view: "text" } opens it. Tool calls and their output are found too when no message holds the words (\`outputs\`; limit: 1 without \`view\` opens one whole).`
