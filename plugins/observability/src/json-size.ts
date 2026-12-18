/** Bytes one UTF-16 string takes as a JSON string literal, quotes and escapes included, as `JSON.stringify` writes it. */
const stringSize = (text: string): number => {
  let bytes = 2
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) bytes += 2
    else if (code < 0x20) bytes += 6
    else if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else bytes += 6
    } else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6
    else bytes += 3
  }
  return bytes
}

const omitted = -1

// oxlint-disable-next-line antislop/no-unknown-parameters -- sizes any value `JSON.stringify` takes: a traced answer is any operation's output
const sizeOf = (key: string, inArray: boolean, raw: unknown, ancestors: Set<object>): number => {
  let value = raw
  if (typeof value === 'object' && value !== null && 'toJSON' in value && typeof value.toJSON === 'function') value = value.toJSON(key)
  if (value instanceof Number || value instanceof String || value instanceof Boolean) value = value.valueOf()
  if (value === null) return 4
  if (typeof value === 'string') return stringSize(value)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value).length : 4
  if (typeof value === 'boolean') return value ? 4 : 5
  if (typeof value === 'bigint') throw new TypeError('a bigint has no JSON form')
  if (typeof value !== 'object') return inArray ? 4 : omitted
  if (ancestors.has(value)) throw new TypeError('a cyclic value has no JSON form')
  ancestors.add(value)
  let bytes = 2
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) bytes += (index > 0 ? 1 : 0) + sizeOf(String(index), true, item, ancestors)
  } else {
    let members = 0
    for (const [name, member] of Object.entries(value)) {
      const size = sizeOf(name, false, member, ancestors)
      if (size === omitted) continue
      bytes += (members > 0 ? 1 : 0) + stringSize(name) + 1 + size
      members += 1
    }
  }
  ancestors.delete(value)
  return bytes
}

/**
 * The UTF-8 size of `JSON.stringify(value)` without building that text: every traced answer is measured, and a large
 * one (a thread's messages) copied to a string per call was the serve's steady garbage. Throws where `JSON.stringify`
 * would (a `bigint`, a cycle); 0 for a value it writes nothing for.
 */
// oxlint-disable-next-line antislop/no-unknown-parameters -- sizes any value `JSON.stringify` takes: a traced answer is any operation's output
export const jsonByteSize = (value: unknown): number => {
  const size = sizeOf('', false, value, new Set())
  return size === omitted ? 0 : size
}
