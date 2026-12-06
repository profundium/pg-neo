import { describe, expect, it } from 'vitest'
import { decodeBinaryArray, decodeTextArray, encodeBinaryArray } from '../src/arrays.js'
import { decodeInt4Binary, encodeInt4Binary } from '../src/binary-codecs.js'
import { OID } from '../src/oids.js'
import { decodeIntText, decodeStringText } from '../src/text-codecs.js'

describe('arrays', () => {
  it('decodes 1D, nested, quoted, NULL vs "NULL", and bounded text arrays', () => {
    expect(decodeTextArray('{}', decodeStringText)).toEqual([])
    expect(decodeTextArray('{1,2,3,NULL}', decodeIntText)).toEqual([1, 2, 3, null])
    expect(decodeTextArray('[1:2][1:2]={{1,2},{3,4}}', decodeIntText)).toEqual([
      [1, 2],
      [3, 4],
    ])
    expect(decodeTextArray('{"a,b","c\\"d","e\\\\f","","NULL",NULL}', decodeStringText)).toEqual([
      'a,b',
      'c"d',
      'e\\f',
      '',
      'NULL',
      null,
    ])
    expect(decodeTextArray('{{},{}}', decodeStringText)).toEqual([[], []])
  })

  it('rejects malformed text arrays', () => {
    expect(() => decodeTextArray('nope', decodeStringText)).toThrow(SyntaxError)
    expect(() => decodeTextArray('{"unterminated}', decodeStringText)).toThrow(SyntaxError)
    expect(() => decodeTextArray('{"a\\', decodeStringText)).toThrow(SyntaxError)
    expect(() => decodeTextArray('{1,2', decodeStringText)).toThrow(SyntaxError)
    expect(() => decodeTextArray('{1,2} extra', decodeStringText)).toThrow(SyntaxError)
    expect(() => decodeTextArray('{"a" "b"}', decodeStringText)).toThrow(SyntaxError)
  })

  it('round-trips 1D and 2D binary arrays with NULLs and empty arrays', () => {
    const emptyBytes = encodeBinaryArray([], OID.INT4, (v) => encodeInt4Binary(v as number), {
      preferredFormat: 1,
    })
    expect(decodeBinaryArray(emptyBytes, decodeInt4Binary)).toEqual([])

    const matrix = [
      [1, null, 3],
      [4, 5, 6],
    ]
    const matrixBytes = encodeBinaryArray(matrix, OID.INT4, (v) => encodeInt4Binary(v as number), {
      preferredFormat: 1,
    })
    expect(decodeBinaryArray(matrixBytes, decodeInt4Binary)).toEqual(matrix)

    expect(() =>
      encodeBinaryArray([[1, 2], [3]], OID.INT4, (v) => encodeInt4Binary(v as number), {
        preferredFormat: 1,
      })
    ).toThrow(RangeError)
  })

  it('validates truncated or negative binary array headers', () => {
    expect(() => decodeBinaryArray(new Uint8Array(8), decodeInt4Binary)).toThrow(RangeError)

    const negNdim = new Uint8Array(12)
    new DataView(negNdim.buffer).setInt32(0, -1, false)
    expect(() => decodeBinaryArray(negNdim, decodeInt4Binary)).toThrow(RangeError)

    const truncDims = new Uint8Array(16)
    new DataView(truncDims.buffer).setInt32(0, 1, false)
    expect(() => decodeBinaryArray(truncDims, decodeInt4Binary)).toThrow(RangeError)

    const negDim = new Uint8Array(20)
    const vNeg = new DataView(negDim.buffer)
    vNeg.setInt32(0, 1, false)
    vNeg.setInt32(12, -2, false)
    expect(() => decodeBinaryArray(negDim, decodeInt4Binary)).toThrow(RangeError)

    const zeroDim = new Uint8Array(20)
    const vZero = new DataView(zeroDim.buffer)
    vZero.setInt32(0, 1, false)
    vZero.setInt32(12, 0, false)
    expect(decodeBinaryArray(zeroDim, decodeInt4Binary)).toEqual([])

    const truncElemLen = new Uint8Array(20)
    const vLen = new DataView(truncElemLen.buffer)
    vLen.setInt32(0, 1, false)
    vLen.setInt32(12, 1, false)
    expect(() => decodeBinaryArray(truncElemLen, decodeInt4Binary)).toThrow(RangeError)

    const badElemLen = new Uint8Array(24)
    const vBad = new DataView(badElemLen.buffer)
    vBad.setInt32(0, 1, false)
    vBad.setInt32(12, 1, false)
    vBad.setInt32(20, 99, false)
    expect(() => decodeBinaryArray(badElemLen, decodeInt4Binary)).toThrow(RangeError)
  })
})
