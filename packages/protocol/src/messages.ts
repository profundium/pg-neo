import type { DatabaseError, DatabaseErrorFields } from './errors.js'

export const BackendTag = {
  Authentication: 0x52, // 'R'
  BackendKeyData: 0x4b, // 'K'
  ParameterStatus: 0x53, // 'S'
  NegotiateProtocolVersion: 0x76, // 'v'
  ReadyForQuery: 0x5a, // 'Z'
  RowDescription: 0x54, // 'T'
  ParameterDescription: 0x74, // 't'
  DataRow: 0x44, // 'D'
  CommandComplete: 0x43, // 'C'
  EmptyQueryResponse: 0x49, // 'I'
  ParseComplete: 0x31, // '1'
  BindComplete: 0x32, // '2'
  CloseComplete: 0x33, // '3'
  NoData: 0x6e, // 'n'
  PortalSuspended: 0x73, // 's'
  ErrorResponse: 0x45, // 'E'
  NoticeResponse: 0x4e, // 'N'
  NotificationResponse: 0x41, // 'A'
  CopyInResponse: 0x47, // 'G'
  CopyOutResponse: 0x48, // 'H'
  CopyBothResponse: 0x57, // 'W'
  CopyData: 0x64, // 'd'
  CopyDone: 0x63, // 'c'
} as const

export const FrontendTag = {
  Password: 0x70, // 'p'
  Query: 0x51, // 'Q'
  Parse: 0x50, // 'P'
  Bind: 0x42, // 'B'
  Describe: 0x44, // 'D'
  Execute: 0x45, // 'E'
  Close: 0x43, // 'C'
  Flush: 0x48, // 'H'
  Sync: 0x53, // 'S'
  Terminate: 0x58, // 'X'
  CopyData: 0x64, // 'd'
  CopyDone: 0x63, // 'c'
  CopyFail: 0x66, // 'f'
} as const

export interface FieldDescription {
  name: string
  tableID: number
  columnID: number
  dataTypeID: number
  dataTypeSize: number
  dataTypeModifier: number
  format: 0 | 1
}

export interface NoticeMessageFields extends DatabaseErrorFields {
  message: string
}

export class BorrowedDataRow {
  readonly buffer: Buffer
  readonly payloadOffset: number
  readonly payloadByteLength: number
  readonly fieldCount: number
  private readonly fieldsStart: number
  private lastIndex = 0
  private lastCursor: number

  constructor(
    buffer: Buffer,
    payloadOffset: number,
    payloadByteLength: number,
    fieldCount: number
  ) {
    this.buffer = buffer
    this.payloadOffset = payloadOffset
    this.payloadByteLength = payloadByteLength
    this.fieldCount = fieldCount
    this.fieldsStart = payloadOffset + 2
    this.lastCursor = this.fieldsStart
  }

  getField(index: number): { offset: number; length: number } | null {
    if (!Number.isInteger(index) || index < 0 || index >= this.fieldCount) {
      throw new RangeError(`Column index ${index} out of bounds (0..${this.fieldCount - 1})`)
    }

    let i: number
    let pos: number
    if (index >= this.lastIndex) {
      i = this.lastIndex
      pos = this.lastCursor
    } else {
      i = 0
      pos = this.fieldsStart
    }

    while (i < index) {
      const len = this.buffer.readInt32BE(pos)
      pos += 4 + (len === -1 ? 0 : len)
      i++
    }

    const len = this.buffer.readInt32BE(pos)
    const valueOffset = pos + 4
    this.lastIndex = index + 1
    this.lastCursor = valueOffset + (len === -1 ? 0 : len)

    if (len === -1) {
      return null
    }
    return { offset: valueOffset, length: len }
  }

  /**
   * Returns a zero-copy Uint8Array view into the current buffer for synchronous consumption.
   */
  getFieldBytes(index: number): Uint8Array | null {
    const slice = this.getField(index)
    if (slice === null) {
      return null
    }
    return new Uint8Array(this.buffer.buffer, this.buffer.byteOffset + slice.offset, slice.length)
  }

  getFieldUtf8(index: number): string | null {
    const slice = this.getField(index)
    if (slice === null) {
      return null
    }
    return this.buffer.toString('utf8', slice.offset, slice.offset + slice.length)
  }

  /**
   * Copies all column payloads into standalone Uint8Arrays safe to retain past callback return.
   */
  toOwned(): Array<Uint8Array | null> {
    const fields: Array<Uint8Array | null> = new Array(this.fieldCount)
    let pos = this.fieldsStart
    for (let i = 0; i < this.fieldCount; i++) {
      const len = this.buffer.readInt32BE(pos)
      pos += 4
      if (len === -1) {
        fields[i] = null
      } else {
        fields[i] = Uint8Array.from(this.buffer.subarray(pos, pos + len))
        pos += len
      }
    }
    return fields
  }
}

export type TransactionStatus = 'I' | 'T' | 'E'

export type BackendMessage =
  | { kind: 'AuthenticationOk' }
  | { kind: 'AuthenticationCleartextPassword' }
  | { kind: 'AuthenticationMD5Password'; salt: Uint8Array }
  | { kind: 'AuthenticationSASL'; mechanisms: string[] }
  | { kind: 'AuthenticationSASLContinue'; data: Uint8Array }
  | { kind: 'AuthenticationSASLFinal'; data: Uint8Array }
  | { kind: 'AuthenticationUnsupported'; authType: number }
  | { kind: 'BackendKeyData'; processId: number; secretKey: Uint8Array }
  | { kind: 'ParameterStatus'; name: string; value: string }
  | { kind: 'NegotiateProtocolVersion'; newestMinorVersion: number; unrecognizedOptions: string[] }
  | { kind: 'ReadyForQuery'; status: TransactionStatus }
  | { kind: 'RowDescription'; fields: FieldDescription[] }
  | { kind: 'ParameterDescription'; dataTypeIDs: number[] }
  | { kind: 'DataRow'; fields: Array<Uint8Array | null> }
  | { kind: 'CommandComplete'; text: string }
  | { kind: 'EmptyQueryResponse' }
  | { kind: 'ParseComplete' }
  | { kind: 'BindComplete' }
  | { kind: 'CloseComplete' }
  | { kind: 'NoData' }
  | { kind: 'PortalSuspended' }
  | { kind: 'ErrorResponse'; error: DatabaseError }
  | { kind: 'NoticeResponse'; notice: NoticeMessageFields }
  | { kind: 'NotificationResponse'; processId: number; channel: string; payload: string }
  | { kind: 'CopyInResponse'; format: 0 | 1; columnFormats: Array<0 | 1> }
  | { kind: 'CopyOutResponse'; format: 0 | 1; columnFormats: Array<0 | 1> }
  | { kind: 'CopyBothResponse'; format: 0 | 1; columnFormats: Array<0 | 1> }
  | { kind: 'CopyData'; chunk: Uint8Array }
  | { kind: 'CopyDone' }
