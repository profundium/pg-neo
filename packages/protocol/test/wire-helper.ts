import { BackendTag } from '../src/index.js'

export function frame(tag: number, buildBody: (chunks: Buffer[]) => void): Buffer {
  const chunks: Buffer[] = []
  buildBody(chunks)
  const body = Buffer.concat(chunks)
  const out = Buffer.allocUnsafe(5 + body.length)
  out[0] = tag
  out.writeInt32BE(4 + body.length, 1)
  body.copy(out, 5)
  return out
}

export function cstr(text: string): Buffer {
  return Buffer.from(`${text}\0`, 'utf8')
}

export function i16(value: number): Buffer {
  const buf = Buffer.allocUnsafe(2)
  buf.writeInt16BE(value, 0)
  return buf
}

export function u16(value: number): Buffer {
  const buf = Buffer.allocUnsafe(2)
  buf.writeUInt16BE(value, 0)
  return buf
}

export function i32(value: number): Buffer {
  const buf = Buffer.allocUnsafe(4)
  buf.writeInt32BE(value, 0)
  return buf
}

export function u32(value: number): Buffer {
  const buf = Buffer.allocUnsafe(4)
  buf.writeUInt32BE(value >>> 0, 0)
  return buf
}

export function buildDataRowFrame(cols: Array<Uint8Array | null>): Buffer {
  return frame(BackendTag.DataRow, (parts) => {
    parts.push(i16(cols.length))
    for (const col of cols) {
      if (col === null) {
        parts.push(i32(-1))
      } else {
        parts.push(i32(col.byteLength), Buffer.from(col))
      }
    }
  })
}
