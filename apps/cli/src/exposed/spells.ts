/**
 * Whether a typed command line belongs to a placement: the line starts with the placement's own words, so `notre traces`
 * and `notre traces list` are the tracing plugin's group and `notre runs inspect` is tracing's command. The reverse (`notre runs`
 * for a placement spelled `runs inspect`) is no evidence: that word belongs to the plugin whose group it is.
 */
export const spells = (placement: ReadonlyArray<string>, words: ReadonlyArray<string>): boolean =>
  placement.length > 0 && placement.length <= words.length && placement.every((word, index) => words[index] === word)
