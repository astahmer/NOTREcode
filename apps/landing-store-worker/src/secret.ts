const utf8 = new TextEncoder()

const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(text)))

/** Compares two secrets in constant time: both are hashed first, so neither length nor a common prefix leaks. */
export const sameSecret = async (given: string, expected: string) => {
  const [left, right] = await Promise.all([digest(given), digest(expected)])
  let difference = expected.length === 0 ? 1 : 0
  for (const [index, byte] of left.entries()) difference |= byte ^ (right[index] ?? 0)
  return difference === 0
}
