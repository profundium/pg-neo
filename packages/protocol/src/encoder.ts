import { FrontendTag } from './messages.js'
import { CANCEL_REQUEST_CODE, PROTOCOL_VERSION_3_0, SSL_REQUEST_CODE } from './protocol-version.js'

const DEFAULT_SLAB_SIZE = 65536
const DEFAULT_MAX_RETAINED_SIZE = 65536

export interface ParseOptions {
  name?: string
  query: string
  types?: readonly number[]
}

export interface BindOptions {
  portal?: string
  statement?: string
  paramFormats?: readonly (0 | 1)[]
  values?: readonly (Uint8Array | string | null | undefined)[]
  resultFormats?: readonly (0 | 1)[]
}

export interface MessageEncoderOptions {
  slabSize?: number
  maxRetainedSize?: number
}

/**
 * Strings up to this many UTF-16 units reserve their worst-case UTF-8 size (3 bytes per unit) and
 * are encoded and measured by one `buf.write`, instead of a separate `Buffer.byteLength` scan.
 */
const SHORT_STRING_CHARS = 1024

function estimateCStringBytes(str: string): number {
  return (str.length <= SHORT_STRING_CHARS ? str.length * 3 : Buffer.byteLength(str, 'utf8')) + 1
}

/**
 * Per-connection PostgreSQL frontend wire encoder backed by a monotonic slab buffer.
 * Previously flushed slices remain valid and are never overwritten by subsequent writes.
 */
export class MessageEncoder {
  private readonly slabSize: number
  private readonly maxRetainedSize: number
  private buf: Buffer
  private frameStart = 0
  private cursor = 0

  constructor(options?: MessageEncoderOptions) {
    this.slabSize = options?.slabSize ?? DEFAULT_SLAB_SIZE
    this.maxRetainedSize = options?.maxRetainedSize ?? DEFAULT_MAX_RETAINED_SIZE
    this.buf = Buffer.allocUnsafe(this.slabSize)
  }

  private ensureCapacity(needed: number): void {
    if (this.cursor + needed <= this.buf.length) {
      return
    }
    const used = this.cursor - this.frameStart
    const required = used + needed
    let nextSize = this.slabSize
    if (required > nextSize) {
      nextSize = required
    }
    const nextBuf = Buffer.allocUnsafe(nextSize)
    if (used > 0) {
      this.buf.copy(nextBuf, 0, this.frameStart, this.cursor)
    }
    this.buf = nextBuf
    this.frameStart = 0
    this.cursor = used
  }

  private beginMessage(tag: number, estimatedBytes = 64): number {
    this.ensureCapacity(5 + estimatedBytes)
    this.buf[this.cursor] = tag
    const relLengthOffset = this.cursor - this.frameStart + 1
    this.cursor += 5
    return relLengthOffset
  }

  private finishMessage(relLengthOffset: number): this {
    const absLengthOffset = this.frameStart + relLengthOffset
    const length = this.cursor - absLengthOffset
    this.buf.writeInt32BE(length, absLengthOffset)
    return this
  }

  private writeInt16(value: number): void {
    this.ensureCapacity(2)
    this.buf.writeInt16BE(value, this.cursor)
    this.cursor += 2
  }

  private writeUInt16(value: number, label = 'count'): void {
    if (value < 0 || value > 0xffff) {
      throw new RangeError(`${label} (${value}) exceeds PostgreSQL wire protocol maximum of 65535`)
    }
    this.ensureCapacity(2)
    this.buf.writeUInt16BE(value, this.cursor)
    this.cursor += 2
  }

  private writeInt32(value: number): void {
    this.ensureCapacity(4)
    this.buf.writeInt32BE(value, this.cursor)
    this.cursor += 4
  }

  private writeUInt32(value: number): void {
    this.ensureCapacity(4)
    this.buf.writeUInt32BE(value >>> 0, this.cursor)
    this.cursor += 4
  }

  private writeCString(str: string): void {
    if (str.length <= SHORT_STRING_CHARS) {
      this.ensureCapacity(str.length * 3 + 1)
      this.cursor += this.buf.write(str, this.cursor)
      this.buf[this.cursor++] = 0
      return
    }
    const byteLen = Buffer.byteLength(str, 'utf8')
    this.ensureCapacity(byteLen + 1)
    if (byteLen > 0) {
      this.buf.write(str, this.cursor, byteLen, 'utf8')
      this.cursor += byteLen
    }
    this.buf[this.cursor++] = 0
  }

  private writeBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) {
      return
    }
    this.ensureCapacity(bytes.byteLength)
    this.buf.set(bytes, this.cursor)
    this.cursor += bytes.byteLength
  }

  private writeLengthPrefixedUtf8(value: string): void {
    if (value.length <= SHORT_STRING_CHARS) {
      this.ensureCapacity(4 + value.length * 3)
      const written = this.buf.write(value, this.cursor + 4)
      this.buf.writeInt32BE(written, this.cursor)
      this.cursor += 4 + written
      return
    }
    const byteLen = Buffer.byteLength(value, 'utf8')
    this.writeInt32(byteLen)
    if (byteLen > 0) {
      this.ensureCapacity(byteLen)
      this.buf.write(value, this.cursor, byteLen, 'utf8')
      this.cursor += byteLen
    }
  }

  private writeTaggedTarget(tag: number, targetType: 'S' | 'P', name: string): this {
    const lenOffset = this.beginMessage(tag, 1 + estimateCStringBytes(name))
    this.ensureCapacity(1)
    this.buf[this.cursor++] = targetType.charCodeAt(0)
    this.writeCString(name)
    return this.finishMessage(lenOffset)
  }

  /**
   * Marks the start of a batched wire frame. Calling begin() is optional; flush() resets the frame marker.
   */
  begin(): this {
    this.frameStart = this.cursor
    return this
  }

  /**
   * Discards any partial/unflushed messages accumulated since begin() / previous flush().
   */
  reset(): this {
    this.cursor = this.frameStart
    return this
  }

  /**
   * Returns a safe, contiguous Buffer containing all messages appended since begin() / previous flush().
   */
  flush(): Buffer {
    const out = this.buf.subarray(this.frameStart, this.cursor)
    if (this.buf.length > this.maxRetainedSize) {
      this.buf = Buffer.allocUnsafe(this.slabSize)
      this.frameStart = 0
      this.cursor = 0
    } else {
      this.frameStart = this.cursor
    }
    return out
  }

  startup(
    params: Record<string, string | undefined>,
    protocolVersion = PROTOCOL_VERSION_3_0
  ): this {
    this.ensureCapacity(64)
    const relStartOffset = this.cursor - this.frameStart
    this.cursor += 4 // reserved for total length
    this.writeUInt32(protocolVersion)
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) {
        this.writeCString(key)
        this.writeCString(value)
      }
    }
    this.ensureCapacity(1)
    this.buf[this.cursor++] = 0
    const absStartOffset = this.frameStart + relStartOffset
    this.buf.writeInt32BE(this.cursor - absStartOffset, absStartOffset)
    return this
  }

  sslRequest(): this {
    this.ensureCapacity(8)
    this.writeInt32(8)
    this.writeInt32(SSL_REQUEST_CODE)
    return this
  }

  cancelRequest(processId: number, secretKey: Uint8Array): this {
    const totalLength = 12 + secretKey.byteLength
    this.ensureCapacity(totalLength)
    this.writeInt32(totalLength)
    this.writeInt32(CANCEL_REQUEST_CODE)
    this.writeInt32(processId)
    this.writeBytes(secretKey)
    return this
  }

  password(password: string): this {
    const lenOffset = this.beginMessage(FrontendTag.Password, Buffer.byteLength(password) + 1)
    this.writeCString(password)
    return this.finishMessage(lenOffset)
  }

  saslInitialResponse(mechanism: string, initialData?: Uint8Array | string): this {
    const mechBytes = Buffer.byteLength(mechanism)
    let dataBytes: Uint8Array | undefined
    if (typeof initialData === 'string') {
      dataBytes = Buffer.from(initialData, 'utf8')
    } else if (initialData !== undefined) {
      dataBytes = initialData
    }
    const payloadEst = mechBytes + 1 + 4 + (dataBytes?.byteLength ?? 0)
    const lenOffset = this.beginMessage(FrontendTag.Password, payloadEst)
    this.writeCString(mechanism)
    if (dataBytes === undefined) {
      this.writeInt32(-1)
    } else {
      this.writeInt32(dataBytes.byteLength)
      this.writeBytes(dataBytes)
    }
    return this.finishMessage(lenOffset)
  }

  saslResponse(data: Uint8Array | string): this {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
    const lenOffset = this.beginMessage(FrontendTag.Password, bytes.byteLength)
    this.writeBytes(bytes)
    return this.finishMessage(lenOffset)
  }

  query(sql: string): this {
    const lenOffset = this.beginMessage(FrontendTag.Query, estimateCStringBytes(sql))
    this.writeCString(sql)
    return this.finishMessage(lenOffset)
  }

  parse(options: ParseOptions): this {
    const name = options.name ?? ''
    const types = options.types ?? []
    const est =
      estimateCStringBytes(name) + estimateCStringBytes(options.query) + 2 + types.length * 4
    const lenOffset = this.beginMessage(FrontendTag.Parse, est)
    this.writeCString(name)
    this.writeCString(options.query)
    this.writeUInt16(types.length, 'Parameter type count')
    for (let i = 0; i < types.length; i++) {
      this.writeUInt32(types[i]!)
    }
    return this.finishMessage(lenOffset)
  }

  bind(options: BindOptions): this {
    const portal = options.portal ?? ''
    const statement = options.statement ?? ''
    const paramFormats = options.paramFormats ?? []
    const values = options.values ?? []
    const resultFormats = options.resultFormats ?? []

    let est =
      estimateCStringBytes(portal) +
      estimateCStringBytes(statement) +
      6 +
      paramFormats.length * 2 +
      resultFormats.length * 2
    for (let i = 0; i < values.length; i++) {
      const value = values[i]
      if (value === null || value === undefined) {
        est += 4
      } else if (typeof value === 'string') {
        est += 4 + (value.length <= SHORT_STRING_CHARS ? value.length * 3 : 64)
      } else {
        est += 4 + value.byteLength
      }
    }

    const lenOffset = this.beginMessage(FrontendTag.Bind, est)
    this.writeCString(portal)
    this.writeCString(statement)

    this.writeUInt16(paramFormats.length, 'Parameter format count')
    for (let i = 0; i < paramFormats.length; i++) {
      this.writeInt16(paramFormats[i]!)
    }

    this.writeUInt16(values.length, 'Parameter count')
    for (let i = 0; i < values.length; i++) {
      const value = values[i]
      if (value === null || value === undefined) {
        this.writeInt32(-1)
      } else if (typeof value === 'string') {
        this.writeLengthPrefixedUtf8(value)
      } else {
        this.writeInt32(value.byteLength)
        this.writeBytes(value)
      }
    }

    this.writeUInt16(resultFormats.length, 'Result format count')
    for (let i = 0; i < resultFormats.length; i++) {
      this.writeInt16(resultFormats[i]!)
    }

    return this.finishMessage(lenOffset)
  }

  describe(type: 'S' | 'P', name = ''): this {
    return this.writeTaggedTarget(FrontendTag.Describe, type, name)
  }

  execute(portal = '', maxRows = 0): this {
    if (portal === '') {
      // Unnamed portal (every query): fixed 10-byte message without generic helpers
      this.ensureCapacity(10)
      this.buf[this.cursor] = FrontendTag.Execute
      this.buf.writeInt32BE(9, this.cursor + 1)
      this.buf[this.cursor + 5] = 0
      this.buf.writeInt32BE(maxRows, this.cursor + 6)
      this.cursor += 10
      return this
    }
    const lenOffset = this.beginMessage(FrontendTag.Execute, estimateCStringBytes(portal) + 4)
    this.writeCString(portal)
    this.writeInt32(maxRows)
    return this.finishMessage(lenOffset)
  }

  close(type: 'S' | 'P', name = ''): this {
    return this.writeTaggedTarget(FrontendTag.Close, type, name)
  }

  flushMessage(): this {
    const lenOffset = this.beginMessage(FrontendTag.Flush, 0)
    return this.finishMessage(lenOffset)
  }

  sync(): this {
    this.ensureCapacity(5)
    this.buf[this.cursor] = FrontendTag.Sync
    this.buf.writeInt32BE(4, this.cursor + 1)
    this.cursor += 5
    return this
  }

  terminate(): this {
    const lenOffset = this.beginMessage(FrontendTag.Terminate, 0)
    return this.finishMessage(lenOffset)
  }

  copyDataHeader(payloadByteLength: number): this {
    this.ensureCapacity(5)
    this.buf[this.cursor] = FrontendTag.CopyData
    this.buf.writeInt32BE(4 + payloadByteLength, this.cursor + 1)
    this.cursor += 5
    return this
  }

  copyData(chunk: Uint8Array): this {
    const lenOffset = this.beginMessage(FrontendTag.CopyData, chunk.byteLength)
    this.writeBytes(chunk)
    return this.finishMessage(lenOffset)
  }

  copyDone(): this {
    const lenOffset = this.beginMessage(FrontendTag.CopyDone, 0)
    return this.finishMessage(lenOffset)
  }

  copyFail(message: string): this {
    const lenOffset = this.beginMessage(FrontendTag.CopyFail, Buffer.byteLength(message) + 1)
    this.writeCString(message)
    return this.finishMessage(lenOffset)
  }
}

export function encodeParseBindDescribeExecuteSync(
  encoder: MessageEncoder,
  parse: ParseOptions,
  bind: BindOptions,
  maxRows = 0
): Buffer {
  return encoder
    .begin()
    .parse(parse)
    .bind(bind)
    .describe('P', bind.portal ?? '')
    .execute(bind.portal ?? '', maxRows)
    .sync()
    .flush()
}
