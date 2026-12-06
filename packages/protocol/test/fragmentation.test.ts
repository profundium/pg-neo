import { describe, expect, it } from 'vitest'
import { type BackendMessage, BackendTag, FrameReader } from '../src/index.js'
import { buildDataRowFrame, cstr, frame, i16, i32, u16, u32 } from './wire-helper.js'

function buildSampleStream(): Buffer {
  return Buffer.concat([
    frame(BackendTag.Authentication, (p) => p.push(i32(0))),
    frame(BackendTag.ParameterStatus, (p) => p.push(cstr('server_version'), cstr('18.0'))),
    frame(BackendTag.BackendKeyData, (p) => p.push(i32(101), Buffer.alloc(16, 0x42))),
    frame(BackendTag.ReadyForQuery, (p) => p.push(Buffer.from('I'))),
    frame(BackendTag.RowDescription, (p) =>
      p.push(
        u16(2),
        cstr('bin_col'),
        u32(0),
        i16(1),
        u32(17),
        i16(-1),
        i32(-1),
        i16(1),
        cstr('txt_col'),
        u32(0),
        i16(2),
        u32(25),
        i16(-1),
        i32(-1),
        i16(0)
      )
    ),
    buildDataRowFrame([
      Uint8Array.from([0x00, 0x80, 0xfe, 0xff]),
      Buffer.from('hello world 🎉', 'utf8'),
    ]),
    buildDataRowFrame([null, Buffer.from('row-2', 'utf8')]),
    frame(BackendTag.CommandComplete, (p) => p.push(cstr('SELECT 2'))),
    frame(BackendTag.NotificationResponse, (p) => p.push(i32(101), cstr('ch'), cstr('payload'))),
    frame(BackendTag.ErrorResponse, (p) =>
      p.push(
        Buffer.from('S'),
        cstr('ERROR'),
        Buffer.from('C'),
        cstr('22P02'),
        Buffer.from('M'),
        cstr('bad'),
        Buffer.from([0])
      )
    ),
    frame(BackendTag.ReadyForQuery, (p) => p.push(Buffer.from('I'))),
  ])
}

function decodeAll(stream: Buffer, chunkSizes: number[]): BackendMessage[] {
  const out: BackendMessage[] = []
  const reader = new FrameReader({ onMessage: (m) => out.push(m) })
  let offset = 0
  let step = 0
  while (offset < stream.length) {
    const size = chunkSizes[step % chunkSizes.length]!
    const end = Math.min(offset + size, stream.length)
    reader.push(stream.subarray(offset, end))
    offset = end
    step++
  }
  return out
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (1664525 * state + 1013904223) >>> 0
    return (state % 23) + 1
  }
}

describe('FrameReader fragmentation fuzzing', () => {
  it('decodes identically across 1-byte, prime-sized, and 50 PRNG chunk splits', () => {
    const wire = buildSampleStream()
    const baseline = decodeAll(wire, [wire.length])
    expect(baseline).toHaveLength(11)

    for (const fixedSize of [1, 2, 3, 7, 13, 31]) {
      expect(decodeAll(wire, [fixedSize])).toEqual(baseline)
    }

    for (let seed = 1; seed <= 50; seed++) {
      const nextSize = makeRng(seed)
      const sizes = Array.from({ length: 64 }, () => nextSize())
      expect(decodeAll(wire, sizes)).toEqual(baseline)
    }
  })
})
