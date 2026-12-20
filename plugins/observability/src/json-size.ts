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

/** Characters `String(value)` writes for a finite number, counted without making the string when it is a plain integer. */
const numberSize = (value: number): number => {
  if (!Number.isInteger(value) || Math.abs(value) >= 1e21) return String(value).length
  let digits = 1
  for (let rest = Math.abs(value); rest >= 10; rest = Math.floor(rest / 10)) digits += 1
  return value < 0 ? digits + 1 : digits
}

/**
 * Walks without allocating: indexed loops, `for…in` over own keys (the keys and order `Object.entries` gives), the
 * array index turned into a key only for a `toJSON` that asks, and the ancestors kept on one reused stack.
 */
// oxlint-disable-next-line antislop/no-unknown-parameters -- sizes any value `JSON.stringify` takes: a traced answer is any operation's output
const sizeOf = (key: string | number, inArray: boolean, raw: unknown, ancestors: Array<object>): number => {
  let value = raw
  if (typeof value === 'object' && value !== null && 'toJSON' in value && typeof value.toJSON === 'function') value = value.toJSON(String(key))
  if (value instanceof Number || value instanceof String || value instanceof Boolean) value = value.valueOf()
  if (value === null) return 4
  if (typeof value === 'string') return stringSize(value)
  if (typeof value === 'number') return Number.isFinite(value) ? numberSize(value) : 4
  if (typeof value === 'boolean') return value ? 4 : 5
  if (typeof value === 'bigint') throw new TypeError('a bigint has no JSON form')
  if (typeof value !== 'object') return inArray ? 4 : omitted
  if (ancestors.includes(value)) throw new TypeError('a cyclic value has no JSON form')
  ancestors.push(value)
  let bytes = 2
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) bytes += (index > 0 ? 1 : 0) + sizeOf(index, true, value[index], ancestors)
  } else {
    let members = 0
    for (const name in value) {
      if (!Object.hasOwn(value, name)) continue
      // oxlint-disable-next-line antislop/no-reflect-get -- reads a member of any object `JSON.stringify` takes, by the key `for…in` just gave
      const size = sizeOf(name, false, Reflect.get(value, name), ancestors)
      if (size === omitted) continue
      bytes += (members > 0 ? 1 : 0) + stringSize(name) + 1 + size
      members += 1
    }
  }
  ancestors.pop()
  return bytes
}

/**
 * The UTF-8 size of `JSON.stringify(value)` without building that text: every traced answer is measured, and a large
 * one (a thread's messages) copied to a string per call was the serve's steady garbage. Throws where `JSON.stringify`
 * would (a `bigint`, a cycle); 0 for a value it writes nothing for.
 */
// oxlint-disable-next-line antislop/no-unknown-parameters -- sizes any value `JSON.stringify` takes: a traced answer is any operation's output
export const jsonByteSize = (value: unknown): number => {
  const size = sizeOf('', false, value, [])
  return size === omitted ? 0 : size
}
