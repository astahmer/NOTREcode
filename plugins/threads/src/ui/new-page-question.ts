/**
 * The words of a new page's heading: `threads.newPageQuestion` with `{project}` as the project's name, or "What should
 * change in <project>?". With no project the words around `{project}` (" in {project}") go too.
 */
export const newPageQuestionOf = (question: string, name: string): string => {
  if (question === '') return name === '' ? 'What should change?' : `What should change in ${name}?`
  return name === '' ? question.replace(/ (?:in|for|on) \{project\}/g, '').replaceAll('{project}', '') : question.replaceAll('{project}', name)
}
