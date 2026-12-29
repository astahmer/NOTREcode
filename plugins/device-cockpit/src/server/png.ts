const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xed_b8_83_20 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

const crc32 = (bytes: Uint8Array, start: number, end: number): number => {
  let value = 0xff_ff_ff_ff
  for (let index = start; index < end; index += 1) {
    const byte = bytes[index] ?? 0
    value = (crcTable[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8)
  }
  return (value ^ 0xff_ff_ff_ff) >>> 0
}

export interface PngDimensions {
  readonly width: number
  readonly height: number
}

const chunkType = (bytes: Uint8Array, offset: number): string =>
  String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0)

export const parsePng = (bytes: Uint8Array): PngDimensions | null => {
  if (bytes.length < PNG_SIGNATURE.length + 25 + 12) {
    return null
  }
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) {
      return null
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset: number = PNG_SIGNATURE.length
  let width: number | null = null
  let height: number | null = null
  let sawIdat = false
  let sawEnd = false
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false)
    const typeAt = offset + 4
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    const crcEnd = dataEnd + 4
    if (crcEnd > bytes.length) {
      return null
    }
    const type = chunkType(bytes, typeAt)
    const expectedCrc = view.getUint32(dataEnd, false)
    if (crc32(bytes, typeAt, dataEnd) !== expectedCrc) {
      return null
    }
    if (type === 'IHDR') {
      if (width !== null || length !== 13) {
        return null
      }
      const candidateWidth = view.getUint32(dataStart, false)
      const candidateHeight = view.getUint32(dataStart + 4, false)
      if (candidateWidth === 0 || candidateHeight === 0) {
        return null
      }
      width = candidateWidth
      height = candidateHeight
    } else if (type === 'IDAT') {
      sawIdat = true
    } else if (type === 'IEND') {
      if (length !== 0) {
        return null
      }
      sawEnd = true
      offset = crcEnd
      break
    }
    offset = crcEnd
  }
  if (width === null || height === null || !sawIdat || !sawEnd || offset !== bytes.length) {
    return null
  }
  return { width, height }
}

export const findPngStart = (bytes: Uint8Array): number => {
  for (let index = 0; index + PNG_SIGNATURE.length <= bytes.length; index += 1) {
    let matches = true
    for (let offset = 0; offset < PNG_SIGNATURE.length; offset += 1) {
      if (bytes[index + offset] !== PNG_SIGNATURE[offset]) {
        matches = false
        break
      }
    }
    if (matches) {
      return index
    }
  }
  return -1
}
