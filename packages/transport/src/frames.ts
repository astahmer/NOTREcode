/** Between two frames of one message: JSON text never holds a raw newline, so a message splits without parsing it. */
export const separator = '\n'

/** The frames of one message, in the order they were sent. */
export const framesOf = (message: string): ReadonlyArray<string> => message.split(separator)
