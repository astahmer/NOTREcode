/** What a text field of fixed words beside patterns takes: one of `words`, or text that starts like one of `starts`. */
export interface Forms {
  readonly words: ReadonlyArray<string>
  readonly starts: ReadonlyArray<string>
}

/** The fixed text a pattern starts with (`role:` for `^role:[\s\S]*?$`); none where it may start another way. */
const startOf = (pattern: string): string | undefined => {
  const literal = /^\^((?:(?:[^\\^$.*+?()[\]{}|]|\\[^\w\s])(?![*?{]))+)/u.exec(pattern)?.[1]
  return literal === undefined || pattern.includes('|') ? undefined : literal.replaceAll(/\\(.)/gu, '$1')
}

/** `personal, project or role:…`. */
const text = (forms: Forms): string => {
  const all = [...forms.words, ...forms.starts.map(start => `${start}…`)]
  return `${all.slice(0, -1).join(', ')} or ${all.at(-1) ?? ''}`
}

/**
 * The first given value that is none of a field's fixed words and starts like none of its patterns, with what to pass
 * instead. A value with a right start is left to the operation's Schema, whose refusal says what is wrong with the rest.
 */
const refused = (forms: Forms | undefined, given: ReadonlyArray<string>): { readonly value: string; readonly hint: string } | undefined => {
  if (forms === undefined) return undefined
  const value = given.find(each => !forms.words.includes(each) && !forms.starts.some(start => each.startsWith(start)))
  return value === undefined ? undefined : { value, hint: `Pass ${text(forms)}.` }
}

export const fieldForms = { startOf, text, refused }
