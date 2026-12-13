import { DatabaseError, type DatabaseErrorFields, ProtocolError } from './errors.js'
import {
  type BackendMessage,
  BackendTag,
  BorrowedDataRow,
  type FieldDescription,
  type NoticeMessageFields,
} from './messages.js'

const DEFAULT_MAX_MESSAGE_SIZE = 64 * 1024 * 1024 // 64 MiB

const asciiCode = (char: string): number => char.charCodeAt(0)

/** Tag byte of the primary message text in ErrorResponse/NoticeResponse; it is not a DatabaseErrorFields key. */
const ERROR_MESSAGE_TAG = asciiCode('M')

/** Field codes of ErrorResponse/NoticeResponse bodies, keyed by their ASCII tag byte. */
const ERROR_FIELD_BY_TAG: Readonly<Record<number, keyof DatabaseErrorFields>> = {
  [asciiCode('S')]: 'severity',
  [asciiCode('V')]: 'severityNonLocalized',
  [asciiCode('C')]: 'code',
  [asciiCode('D')]: 'detail',
  [asciiCode('H')]: 'hint',
  [asciiCode('P')]: 'position',
  [asciiCode('p')]: 'internalPosition',
  [asciiCode('q')]: 'internalQuery',
  [asciiCode('W')]: 'where',
  [asciiCode('s')]: 'schema',
  [asciiCode('t')]: 'table',
  [asciiCode('c')]: 'column',
  [asciiCode('d')]: 'dataType',
  [asciiCode('n')]: 'constraint',
  [asciiCode('F')]: 'file',
  [asciiCode('L')]: 'line',
  [asciiCode('R')]: 'routine',
}

const MSG_PARSE_COMPLETE: BackendMessage = Object.freeze({ kind: 'ParseComplete' })
const MSG_BIND_COMPLETE: BackendMessage = Object.freeze({ kind: 'BindComplete' })
const MSG_CLOSE_COMPLETE: BackendMessage = Object.freeze({ kind: 'CloseComplete' })
const MSG_NO_DATA: BackendMessage = Object.freeze({ kind: 'NoData' })
const MSG_PORTAL_SUSPENDED: BackendMessage = Object.freeze({ kind: 'PortalSuspended' })
const MSG_EMPTY_QUERY_RESPONSE: BackendMessage = Object.freeze({ kind: 'EmptyQueryResponse' })
const MSG_COPY_DONE: BackendMessage = Object.freeze({ kind: 'CopyDone' })
const MSG_READY_IDLE: BackendMessage = Object.freeze({ kind: 'ReadyForQuery', status: 'I' })
const MSG_READY_TX: BackendMessage = Object.freeze({ kind: 'ReadyForQuery', status: 'T' })
const MSG_READY_ERROR: BackendMessage = Object.freeze({ kind: 'ReadyForQuery', status: 'E' })

export interface FrameReaderOptions {
  maxMessageSize?: number
  onMessage: (message: BackendMessage) => void
  /**
   * Optional synchronous zero-copy DataRow hook.
   * When omitted, DataRow messages are copied into owned Uint8Arrays and emitted via onMessage.
   */
  onDataRow?: (row: BorrowedDataRow) => void
  /**
   * Optional synchronous raw DataRow hook bypassing BorrowedDataRow allocation.
   * The buffer slice is valid only for the duration of this synchronous callback.
   */
  onDataRowRaw?: (
    buf: Buffer,
    payloadOffset: number,
    payloadByteLength: number,
    fieldCount: number
  ) => void
  /**
   * Whether `FrameReader` pre-validates DataRow column lengths before calling `onDataRowRaw`.
   * Set `false` when the raw callback validates column bounds while decoding in a single pass.
   * Defaults to `true`.
   */
  validateRawDataRow?: boolean
}

// biome-ignore format: one case per length reads as a table
function shortAscii(b: Buffer, o: number, length: number): string {
  switch (length) {
    case 0: return ''
    case 1: return String.fromCharCode(b[o]!)
    case 2: return String.fromCharCode(b[o]!, b[o + 1]!)
    case 3: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!)
    case 4: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!)
    case 5: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!)
    case 6: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!)
    case 7: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!, b[o + 6]!)
    case 8: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!)
    case 9: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!, b[o + 8]!)
    case 10: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!, b[o + 8]!, b[o + 9]!)
    case 11: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!, b[o + 8]!, b[o + 9]!, b[o + 10]!)
    default: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!, b[o + 8]!, b[o + 9]!, b[o + 10]!, b[o + 11]!)
  }
}

/** Validates DataRow column lengths and exact frame termination after the 2-byte fieldCount. */
export function validateDataRowPayload(
  buf: Buffer,
  bodyStart: number,
  bodyLen: number,
  fieldCount: number,
  tag: number = BackendTag.DataRow
): void {
  const msgEnd = bodyStart + bodyLen
  let cursor = bodyStart + 2
  for (let i = 0; i < fieldCount; i++) {
    if (cursor + 4 > msgEnd) {
      throw new ProtocolError('MALFORMED_DATA_ROW', 'Truncated DataRow column length', tag)
    }
    const colLen = buf.readInt32BE(cursor)
    cursor += 4
    if (colLen === -1) {
      continue
    }
    if (colLen < -1 || cursor + colLen > msgEnd) {
      throw new ProtocolError('MALFORMED_DATA_ROW', `Invalid DataRow column length ${colLen}`, tag)
    }
    cursor += colLen
  }
  if (cursor !== msgEnd) {
    throw new ProtocolError('MALFORMED_DATA_ROW', 'Trailing bytes in DataRow frame', tag)
  }
}

function toNodeBuffer(chunk: Uint8Array): Buffer {
  if (Buffer.isBuffer(chunk)) {
    return chunk
  }
  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
}

/**
 * Chunked PostgreSQL backend protocol reader with O(1) framing overhead,
 * strict length bounds before allocation, and zero-copy BorrowedDataRow support.
 */
export class FrameReader {
  private readonly maxMessageSize: number
  private readonly onMessage: (message: BackendMessage) => void
  private readonly onDataRow: ((row: BorrowedDataRow) => void) | undefined
  private readonly onDataRowRaw:
    | ((buf: Buffer, payloadOffset: number, payloadByteLength: number, fieldCount: number) => void)
    | undefined
  private readonly validateRawDataRow: boolean

  private chunks: Buffer[] = []
  private headIndex = 0
  private headOffset = 0
  private bufferedBytes = 0
  private generation = 0
  private readonly headerScratch = Buffer.allocUnsafe(5)

  constructor(options: FrameReaderOptions) {
    this.maxMessageSize = options.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE
    this.onMessage = options.onMessage
    this.onDataRow = options.onDataRow
    this.onDataRowRaw = options.onDataRowRaw
    this.validateRawDataRow = options.validateRawDataRow ?? true
  }

  reset(): void {
    this.chunks = []
    this.headIndex = 0
    this.headOffset = 0
    this.bufferedBytes = 0
    this.generation++
  }

  push(chunk: Uint8Array): void {
    const chunkLen = chunk.byteLength
    if (chunkLen === 0) {
      return
    }
    const buf = toNodeBuffer(chunk)

    // Fast path: socket stream is frame-aligned with nothing buffered yet
    if (this.bufferedBytes === 0) {
      const gen = this.generation
      let offset = 0
      while (chunkLen - offset >= 5) {
        const tag = buf[offset]!
        const length = buf.readInt32BE(offset + 1)
        if (length < 4) {
          throw new ProtocolError(
            'INVALID_MESSAGE_LENGTH',
            `Invalid PostgreSQL message length ${length} (must be >= 4)`,
            tag
          )
        }
        if (length > this.maxMessageSize) {
          throw new ProtocolError(
            'MESSAGE_TOO_LARGE',
            `PostgreSQL message length ${length} exceeds maxMessageSize (${this.maxMessageSize})`,
            tag
          )
        }
        const totalSize = 1 + length
        if (chunkLen - offset < totalSize) {
          break
        }
        this.parseFrame(tag, buf, offset + 5, length - 4)
        offset += totalSize
        if (this.generation !== gen) {
          return
        }
      }
      if (offset < chunkLen) {
        const rem = buf.subarray(offset)
        this.chunks.push(rem)
        this.bufferedBytes = rem.length
      }
      return
    }

    this.chunks.push(buf)
    this.bufferedBytes += chunkLen

    while (this.bufferedBytes >= 5) {
      const head = this.chunks[this.headIndex]!
      const headAvail = head.length - this.headOffset

      // Peek 5-byte [tag, int32 length] header
      let tag: number
      let length: number
      if (headAvail >= 5) {
        tag = head[this.headOffset]!
        length = head.readInt32BE(this.headOffset + 1)
      } else {
        this.peekBytes(this.headerScratch, 5)
        tag = this.headerScratch[0]!
        length = this.headerScratch.readInt32BE(1)
      }

      if (length < 4) {
        throw new ProtocolError(
          'INVALID_MESSAGE_LENGTH',
          `Invalid PostgreSQL message length ${length} (must be >= 4)`,
          tag
        )
      }
      if (length > this.maxMessageSize) {
        throw new ProtocolError(
          'MESSAGE_TOO_LARGE',
          `PostgreSQL message length ${length} exceeds maxMessageSize (${this.maxMessageSize})`,
          tag
        )
      }

      const totalSize = 1 + length
      if (this.bufferedBytes < totalSize) {
        break
      }

      if (headAvail >= totalSize) {
        // Fast path: entire message lives inside the current head chunk -> zero copies
        this.parseFrame(tag, head, this.headOffset + 5, length - 4)
        this.consumeBytes(totalSize)
      } else {
        // Spanning path: copy exactly totalSize bytes for this frame only
        const frame = Buffer.allocUnsafe(totalSize)
        this.readBytes(frame, totalSize)
        this.parseFrame(tag, frame, 5, length - 4)
      }
    }

    if (this.headIndex > 0) {
      if (this.headIndex >= this.chunks.length) {
        this.chunks = []
        this.headIndex = 0
        this.headOffset = 0
      } else if (this.headIndex >= 32) {
        this.chunks = this.chunks.slice(this.headIndex)
        this.headIndex = 0
      }
    }
  }

  private peekBytes(dest: Buffer, count: number): void {
    let chunkIdx = this.headIndex
    let chunkOff = this.headOffset
    let written = 0
    while (written < count) {
      const chunk = this.chunks[chunkIdx]!
      const take = Math.min(count - written, chunk.length - chunkOff)
      chunk.copy(dest, written, chunkOff, chunkOff + take)
      written += take
      chunkIdx++
      chunkOff = 0
    }
  }

  private readBytes(dest: Buffer, count: number): void {
    let written = 0
    while (written < count) {
      const chunk = this.chunks[this.headIndex]!
      const avail = chunk.length - this.headOffset
      const take = Math.min(count - written, avail)
      chunk.copy(dest, written, this.headOffset, this.headOffset + take)
      written += take
      this.bufferedBytes -= take
      if (take === avail) {
        this.headIndex++
        this.headOffset = 0
      } else {
        this.headOffset += take
      }
    }
  }

  private consumeBytes(count: number): void {
    let remaining = count
    while (remaining > 0) {
      const chunk = this.chunks[this.headIndex]!
      const avail = chunk.length - this.headOffset
      if (avail <= remaining) {
        remaining -= avail
        this.bufferedBytes -= avail
        this.headIndex++
        this.headOffset = 0
      } else {
        this.headOffset += remaining
        this.bufferedBytes -= remaining
        remaining = 0
      }
    }
  }

  private readCString(buf: Buffer, pos: number, end: number, tag: number): [string, number] {
    const nulIdx = buf.indexOf(0, pos)
    if (nulIdx === -1 || nulIdx >= end) {
      throw new ProtocolError('TRUNCATED_MESSAGE', 'Unterminated C-string in PostgreSQL frame', tag)
    }
    return [buf.toString('utf8', pos, nulIdx), nulIdx + 1]
  }

  private parseFrame(tag: number, buf: Buffer, bodyStart: number, bodyLen: number): void {
    const msgEnd = bodyStart + bodyLen

    switch (tag) {
      case BackendTag.DataRow:
        this.parseDataRowFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.RowDescription:
        this.parseRowDescriptionFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.CommandComplete:
        this.parseCommandCompleteFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.ReadyForQuery:
        this.parseReadyForQueryFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.ParseComplete:
        this.onMessage(MSG_PARSE_COMPLETE)
        return
      case BackendTag.BindComplete:
        this.onMessage(MSG_BIND_COMPLETE)
        return
      case BackendTag.CloseComplete:
        this.onMessage(MSG_CLOSE_COMPLETE)
        return
      case BackendTag.NoData:
        this.onMessage(MSG_NO_DATA)
        return
      case BackendTag.PortalSuspended:
        this.onMessage(MSG_PORTAL_SUSPENDED)
        return
      case BackendTag.EmptyQueryResponse:
        this.onMessage(MSG_EMPTY_QUERY_RESPONSE)
        return
      case BackendTag.ParameterStatus:
        this.parseParameterStatusFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.BackendKeyData:
        this.parseBackendKeyDataFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.NegotiateProtocolVersion:
        this.parseNegotiateProtocolVersionFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.Authentication:
        this.parseAuthenticationFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.ParameterDescription:
        this.parseParameterDescriptionFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.ErrorResponse:
        this.parseErrorResponseFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.NoticeResponse:
        this.parseNoticeResponseFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.NotificationResponse:
        this.parseNotificationResponseFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.CopyInResponse:
      case BackendTag.CopyOutResponse:
      case BackendTag.CopyBothResponse:
        this.parseCopyResponseFrame(tag, buf, bodyStart, bodyLen)
        return
      case BackendTag.CopyData:
        this.onMessage({
          kind: 'CopyData',
          chunk: Uint8Array.from(buf.subarray(bodyStart, msgEnd)),
        })
        return
      case BackendTag.CopyDone:
        this.onMessage(MSG_COPY_DONE)
        return
      default:
        throw new ProtocolError(
          'UNKNOWN_MESSAGE_TYPE',
          `Unknown PostgreSQL backend message tag: 0x${tag.toString(16)}`,
          tag
        )
    }
  }

  private parseCommandCompleteFrame(
    tag: number,
    buf: Buffer,
    bodyStart: number,
    bodyLen: number
  ): void {
    const msgEnd = bodyStart + bodyLen
    // Most CommandComplete tags (e.g. 'SELECT 1', 'INSERT 0 1') are short NUL-terminated ASCII
    if (bodyLen > 1 && bodyLen <= 25 && buf[msgEnd - 1] === 0) {
      const strEnd = msgEnd - 1
      let bits = 0
      let hasEarlyNul = false
      for (let i = bodyStart; i < strEnd; i++) {
        const b = buf[i]!
        if (b === 0) {
          hasEarlyNul = true
          break
        }
        bits |= b
      }
      if (!hasEarlyNul && bits <= 0x7f) {
        const len = strEnd - bodyStart
        const text =
          len <= 12
            ? shortAscii(buf, bodyStart, len)
            : shortAscii(buf, bodyStart, 12) + shortAscii(buf, bodyStart + 12, len - 12)
        this.onMessage({ kind: 'CommandComplete', text })
        return
      }
    }
    const [text] = this.readCString(buf, bodyStart, msgEnd, tag)
    this.onMessage({ kind: 'CommandComplete', text })
  }

  private parseParameterStatusFrame(
    tag: number,
    buf: Buffer,
    bodyStart: number,
    bodyLen: number
  ): void {
    const msgEnd = bodyStart + bodyLen
    const [name, afterName] = this.readCString(buf, bodyStart, msgEnd, tag)
    const [value] = this.readCString(buf, afterName, msgEnd, tag)
    this.onMessage({ kind: 'ParameterStatus', name, value })
  }

  private parseErrorResponseFrame(
    tag: number,
    buf: Buffer,
    bodyStart: number,
    bodyLen: number
  ): void {
    const parsed = this.parseErrorOrNoticeFields(buf, bodyStart, bodyStart + bodyLen, tag)
    this.onMessage({
      kind: 'ErrorResponse',
      error: new DatabaseError(parsed.message, bodyLen + 4, parsed.fields),
    })
  }

  private parseNoticeResponseFrame(
    tag: number,
    buf: Buffer,
    bodyStart: number,
    bodyLen: number
  ): void {
    const parsed = this.parseErrorOrNoticeFields(buf, bodyStart, bodyStart + bodyLen, tag)
    const notice: NoticeMessageFields = { ...parsed.fields, message: parsed.message }
    this.onMessage({ kind: 'NoticeResponse', notice })
  }

  private parseDataRowFrame(tag: number, buf: Buffer, bodyStart: number, bodyLen: number): void {
    if (bodyLen < 2) {
      throw new ProtocolError('MALFORMED_DATA_ROW', 'Truncated DataRow header', tag)
    }
    const fieldCount = buf.readInt16BE(bodyStart)
    if (fieldCount < 0) {
      throw new ProtocolError(
        'MALFORMED_DATA_ROW',
        `Negative DataRow fieldCount ${fieldCount}`,
        tag
      )
    }
    if (!this.validateRawDataRow && this.onDataRowRaw !== undefined) {
      this.onDataRowRaw(buf, bodyStart, bodyLen, fieldCount)
      return
    }
    validateDataRowPayload(buf, bodyStart, bodyLen, fieldCount, tag)

    if (this.onDataRowRaw !== undefined) {
      this.onDataRowRaw(buf, bodyStart, bodyLen, fieldCount)
      return
    }
    const borrowed = new BorrowedDataRow(buf, bodyStart, bodyLen, fieldCount)
    if (this.onDataRow !== undefined) {
      this.onDataRow(borrowed)
    } else {
      this.onMessage({ kind: 'DataRow', fields: borrowed.toOwned() })
    }
  }

  private parseRowDescriptionFrame(
    tag: number,
    buf: Buffer,
    bodyStart: number,
    bodyLen: number
  ): void {
    const msgEnd = bodyStart + bodyLen
    if (bodyLen < 2) {
      throw new ProtocolError('TRUNCATED_MESSAGE', 'Truncated RowDescription', tag)
    }
    const count = buf.readUInt16BE(bodyStart)
    let pos = bodyStart + 2
    const fields: FieldDescription[] = new Array(count)
    for (let i = 0; i < count; i++) {
      const [name, afterName] = this.readCString(buf, pos, msgEnd, tag)
      if (afterName + 18 > msgEnd) {
        throw new ProtocolError('TRUNCATED_MESSAGE', 'Truncated RowDescription field', tag)
      }
      const tableID = buf.readUInt32BE(afterName)
      const columnID = buf.readInt16BE(afterName + 4)
      const dataTypeID = buf.readUInt32BE(afterName + 6)
      const dataTypeSize = buf.readInt16BE(afterName + 10)
      const dataTypeModifier = buf.readInt32BE(afterName + 12)
      const format = buf.readInt16BE(afterName + 16) === 1 ? 1 : 0
      fields[i] = {
        name,
        tableID,
        columnID,
        dataTypeID,
        dataTypeSize,
        dataTypeModifier,
        format,
      }
      pos = afterName + 18
    }
    this.onMessage({ kind: 'RowDescription', fields })
  }

  private parseReadyForQueryFrame(
    tag: number,
    buf: Buffer,
    bodyStart: number,
    bodyLen: number
  ): void {
    if (bodyLen !== 1) {
      throw new ProtocolError('TRUNCATED_MESSAGE', 'Invalid ReadyForQuery length', tag)
    }
    const code = buf[bodyStart]!
    if (code === 0x49 /* 'I' */) {
      this.onMessage(MSG_READY_IDLE)
      return
    }
    if (code === 0x54 /* 'T' */) {
      this.onMessage(MSG_READY_TX)
      return
    }
    if (code === 0x45 /* 'E' */) {
      this.onMessage(MSG_READY_ERROR)
      return
    }
    throw new ProtocolError(
      'UNKNOWN_MESSAGE_TYPE',
      `Invalid ReadyForQuery status: ${String.fromCharCode(code)}`,
      tag
    )
  }

  private parseBackendKeyDataFrame(
    tag: number,
    buf: Buffer,
    bodyStart: number,
    bodyLen: number
  ): void {
    if (bodyLen < 8) {
      throw new ProtocolError('TRUNCATED_MESSAGE', 'Truncated BackendKeyData', tag)
    }
    if (bodyLen > 260) {
      throw new ProtocolError(
        'INVALID_MESSAGE_LENGTH',
        `BackendKeyData length ${bodyLen} exceeds maximum 260 bytes`,
        tag
      )
    }
    const processId = buf.readInt32BE(bodyStart)
    const secretKey = Uint8Array.from(buf.subarray(bodyStart + 4, bodyStart + bodyLen))
    this.onMessage({ kind: 'BackendKeyData', processId, secretKey })
  }

  private parseNegotiateProtocolVersionFrame(
    tag: number,
    buf: Buffer,
    bodyStart: number,
    bodyLen: number
  ): void {
    const msgEnd = bodyStart + bodyLen
    if (bodyLen < 8) {
      throw new ProtocolError('TRUNCATED_MESSAGE', 'Truncated NegotiateProtocolVersion', tag)
    }
    // PostgreSQL encodes PG_PROTOCOL(major, minor) = (major << 16) | minor in this Int32 field
    const newestMinorVersion = buf.readInt32BE(bodyStart) & 0xffff
    const unrecognizedCount = buf.readInt32BE(bodyStart + 4)
    if (unrecognizedCount < 0 || unrecognizedCount > bodyLen - 8) {
      throw new ProtocolError(
        'INVALID_MESSAGE_LENGTH',
        `Invalid NegotiateProtocolVersion option count ${unrecognizedCount}`,
        tag
      )
    }
    let pos = bodyStart + 8
    const unrecognizedOptions: string[] = new Array(unrecognizedCount)
    for (let i = 0; i < unrecognizedCount; i++) {
      const [opt, nextPos] = this.readCString(buf, pos, msgEnd, tag)
      unrecognizedOptions[i] = opt
      pos = nextPos
    }
    this.onMessage({
      kind: 'NegotiateProtocolVersion',
      newestMinorVersion,
      unrecognizedOptions,
    })
  }

  private parseAuthenticationFrame(
    tag: number,
    buf: Buffer,
    bodyStart: number,
    bodyLen: number
  ): void {
    const msgEnd = bodyStart + bodyLen
    if (bodyLen < 4) {
      throw new ProtocolError('TRUNCATED_MESSAGE', 'Truncated Authentication frame', tag)
    }
    const authType = buf.readInt32BE(bodyStart)
    const payloadStart = bodyStart + 4
    switch (authType) {
      case 0:
        this.onMessage({ kind: 'AuthenticationOk' })
        return
      case 3:
        this.onMessage({ kind: 'AuthenticationCleartextPassword' })
        return
      case 5:
        if (payloadStart + 4 > msgEnd) {
          throw new ProtocolError('TRUNCATED_MESSAGE', 'Truncated MD5 salt', tag)
        }
        this.onMessage({
          kind: 'AuthenticationMD5Password',
          salt: Uint8Array.from(buf.subarray(payloadStart, payloadStart + 4)),
        })
        return
      case 10: {
        const mechanisms: string[] = []
        let pos = payloadStart
        while (pos < msgEnd) {
          const [mech, nextPos] = this.readCString(buf, pos, msgEnd, tag)
          pos = nextPos
          if (mech === '') {
            break
          }
          mechanisms.push(mech)
        }
        this.onMessage({ kind: 'AuthenticationSASL', mechanisms })
        return
      }
      case 11:
        this.onMessage({
          kind: 'AuthenticationSASLContinue',
          data: Uint8Array.from(buf.subarray(payloadStart, msgEnd)),
        })
        return
      case 12:
        this.onMessage({
          kind: 'AuthenticationSASLFinal',
          data: Uint8Array.from(buf.subarray(payloadStart, msgEnd)),
        })
        return
      default:
        this.onMessage({ kind: 'AuthenticationUnsupported', authType })
    }
  }

  private parseParameterDescriptionFrame(
    tag: number,
    buf: Buffer,
    bodyStart: number,
    bodyLen: number
  ): void {
    if (bodyLen < 2) {
      throw new ProtocolError('TRUNCATED_MESSAGE', 'Truncated ParameterDescription', tag)
    }
    const count = buf.readUInt16BE(bodyStart)
    if (bodyStart + 2 + count * 4 > bodyStart + bodyLen) {
      throw new ProtocolError('TRUNCATED_MESSAGE', 'Truncated ParameterDescription OIDs', tag)
    }
    const dataTypeIDs: number[] = new Array(count)
    let pos = bodyStart + 2
    for (let i = 0; i < count; i++) {
      dataTypeIDs[i] = buf.readUInt32BE(pos)
      pos += 4
    }
    this.onMessage({ kind: 'ParameterDescription', dataTypeIDs })
  }

  private parseNotificationResponseFrame(
    tag: number,
    buf: Buffer,
    bodyStart: number,
    bodyLen: number
  ): void {
    const msgEnd = bodyStart + bodyLen
    if (bodyLen < 6) {
      throw new ProtocolError('TRUNCATED_MESSAGE', 'Truncated NotificationResponse', tag)
    }
    const processId = buf.readInt32BE(bodyStart)
    const [channel, afterChannel] = this.readCString(buf, bodyStart + 4, msgEnd, tag)
    const [payload] = this.readCString(buf, afterChannel, msgEnd, tag)
    this.onMessage({ kind: 'NotificationResponse', processId, channel, payload })
  }

  private parseCopyResponseFrame(
    tag: number,
    buf: Buffer,
    bodyStart: number,
    bodyLen: number
  ): void {
    if (bodyLen < 3) {
      throw new ProtocolError('TRUNCATED_MESSAGE', 'Truncated CopyResponse', tag)
    }
    const format = buf[bodyStart] === 1 ? 1 : 0
    const colCount = buf.readUInt16BE(bodyStart + 1)
    if (bodyStart + 3 + colCount * 2 > bodyStart + bodyLen) {
      throw new ProtocolError('TRUNCATED_MESSAGE', 'Truncated CopyResponse column formats', tag)
    }
    const columnFormats: Array<0 | 1> = new Array(colCount)
    let pos = bodyStart + 3
    for (let i = 0; i < colCount; i++) {
      columnFormats[i] = buf.readInt16BE(pos) === 1 ? 1 : 0
      pos += 2
    }
    const kind =
      tag === BackendTag.CopyInResponse
        ? 'CopyInResponse'
        : tag === BackendTag.CopyOutResponse
          ? 'CopyOutResponse'
          : 'CopyBothResponse'
    this.onMessage({ kind, format, columnFormats })
  }

  private parseErrorOrNoticeFields(
    buf: Buffer,
    start: number,
    end: number,
    tag: number
  ): { message: string; fields: DatabaseErrorFields } {
    const fields: DatabaseErrorFields = {}
    let message = ''
    let pos = start
    while (pos < end) {
      const codeByte = buf[pos++]!
      if (codeByte === 0) {
        break
      }
      const [val, nextPos] = this.readCString(buf, pos, end, tag)
      pos = nextPos
      if (codeByte === ERROR_MESSAGE_TAG) {
        message = val
        continue
      }
      const field = ERROR_FIELD_BY_TAG[codeByte]
      if (field !== undefined) {
        fields[field] = val
      }
    }
    return { message, fields }
  }
}
