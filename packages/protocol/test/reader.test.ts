import { describe, expect, it } from 'vitest'
import {
  type BackendMessage,
  BackendTag,
  type BorrowedDataRow,
  DatabaseError,
  FrameReader,
  ProtocolError,
} from '../src/index.js'
import { buildDataRowFrame, cstr, frame, i16, i32, u16, u32 } from './wire-helper.js'

describe('DatabaseError', () => {
  it('exposes SQLSTATE helper predicates', () => {
    const ser = new DatabaseError('could not serialize', 32, { code: '40001' })
    expect(ser.isSerializationFailure()).toBe(true)
    expect(ser.isDeadlock()).toBe(false)
    expect(ser.isUniqueViolation()).toBe(false)
    expect(ser.isTransient()).toBe(true)
    expect(ser.safeToRetry).toBe(true)

    const deadlock = new DatabaseError('deadlock', 32, { code: '40P01' })
    expect(deadlock.isDeadlock()).toBe(true)
    expect(deadlock.safeToRetry).toBe(true)

    const uniq = new DatabaseError('duplicate key', 32, { code: '23505', constraint: 'users_pkey' })
    expect(uniq.isUniqueViolation()).toBe(true)
    expect(uniq.isTransient()).toBe(false)
    expect(uniq.safeToRetry).toBe(false)

    const noCode = new DatabaseError('unknown', 10, {})
    expect(noCode.isTransient()).toBe(false)

    const connErr = new DatabaseError('conn failure', 10, { code: '08006' })
    expect(connErr.isTransient()).toBe(true)
  })
})

describe('FrameReader', () => {
  it('decodes all backend message kinds accurately', () => {
    const messages: BackendMessage[] = []
    const reader = new FrameReader({ onMessage: (m) => messages.push(m) })

    const wire = Buffer.concat([
      frame(BackendTag.Authentication, (p) => p.push(i32(0))),
      frame(BackendTag.Authentication, (p) => p.push(i32(3))),
      frame(BackendTag.Authentication, (p) => p.push(i32(5), Buffer.from([1, 2, 3, 4]))),
      frame(BackendTag.Authentication, (p) =>
        p.push(i32(10), cstr('SCRAM-SHA-256'), cstr('SCRAM-SHA-256-PLUS'), Buffer.from([0]))
      ),
      frame(BackendTag.Authentication, (p) => p.push(i32(11), Buffer.from('r=abc', 'utf8'))),
      frame(BackendTag.Authentication, (p) => p.push(i32(12), Buffer.from('v=xyz', 'utf8'))),
      frame(BackendTag.Authentication, (p) => p.push(i32(99))),
      frame(BackendTag.BackendKeyData, (p) => p.push(i32(1234), Buffer.from([9, 8, 7, 6]))),
      frame(BackendTag.BackendKeyData, (p) => p.push(i32(5678), Buffer.alloc(32, 0xab))),
      frame(BackendTag.ParameterStatus, (p) => p.push(cstr('TimeZone'), cstr('UTC'))),
      frame(BackendTag.NegotiateProtocolVersion, (p) => p.push(i32(0), i32(1), cstr('opt_x'))),
      frame(BackendTag.ParameterDescription, (p) => p.push(u16(2), u32(23), u32(25))),
      frame(BackendTag.RowDescription, (p) =>
        p.push(u16(1), cstr('id'), u32(100), i16(1), u32(23), i16(4), i32(-1), i16(1))
      ),
      buildDataRowFrame([Buffer.from([0x00, 0x00, 0x00, 0x2a]), null]),
      frame(BackendTag.CommandComplete, (p) => p.push(cstr('SELECT 1'))),
      frame(BackendTag.EmptyQueryResponse, () => {}),
      frame(BackendTag.ParseComplete, () => {}),
      frame(BackendTag.BindComplete, () => {}),
      frame(BackendTag.CloseComplete, () => {}),
      frame(BackendTag.NoData, () => {}),
      frame(BackendTag.PortalSuspended, () => {}),
      frame(BackendTag.ErrorResponse, (p) =>
        p.push(
          Buffer.from('S'),
          cstr('ERROR'),
          Buffer.from('V'),
          cstr('ERROR'),
          Buffer.from('C'),
          cstr('23505'),
          Buffer.from('M'),
          cstr('dup'),
          Buffer.from('D'),
          cstr('detail'),
          Buffer.from('H'),
          cstr('hint'),
          Buffer.from('P'),
          cstr('10'),
          Buffer.from('p'),
          cstr('2'),
          Buffer.from('q'),
          cstr('SELECT 1'),
          Buffer.from('W'),
          cstr('PL/pgSQL'),
          Buffer.from('s'),
          cstr('public'),
          Buffer.from('t'),
          cstr('users'),
          Buffer.from('c'),
          cstr('email'),
          Buffer.from('d'),
          cstr('text'),
          Buffer.from('n'),
          cstr('users_email_key'),
          Buffer.from('F'),
          cstr('nbtinsert.c'),
          Buffer.from('L'),
          cstr('666'),
          Buffer.from('R'),
          cstr('_bt_check_unique'),
          Buffer.from([0])
        )
      ),
      frame(BackendTag.NoticeResponse, (p) =>
        p.push(Buffer.from('S'), cstr('NOTICE'), Buffer.from('M'), cstr('hi'), Buffer.from([0]))
      ),
      frame(BackendTag.NotificationResponse, (p) =>
        p.push(i32(777), cstr('events'), cstr('{"ok":true}'))
      ),
      frame(BackendTag.CopyInResponse, (p) => p.push(Buffer.from([0]), u16(1), i16(0))),
      frame(BackendTag.CopyOutResponse, (p) => p.push(Buffer.from([1]), u16(1), i16(1))),
      frame(BackendTag.CopyBothResponse, (p) => p.push(Buffer.from([0]), u16(0))),
      frame(BackendTag.CopyData, (p) => p.push(Buffer.from('abc\n'))),
      frame(BackendTag.CopyDone, () => {}),
      frame(BackendTag.ReadyForQuery, (p) => p.push(Buffer.from('I'))),
    ])

    reader.push(new Uint8Array(0))
    reader.push(wire)

    expect(messages).toHaveLength(30)
    expect(messages[0]).toEqual({ kind: 'AuthenticationOk' })
    expect(messages[2]).toEqual({
      kind: 'AuthenticationMD5Password',
      salt: Uint8Array.from([1, 2, 3, 4]),
    })
    expect(messages[3]).toEqual({
      kind: 'AuthenticationSASL',
      mechanisms: ['SCRAM-SHA-256', 'SCRAM-SHA-256-PLUS'],
    })
    expect(messages[8]).toMatchObject({
      kind: 'BackendKeyData',
      processId: 5678,
    })
    expect(
      (messages[8] as Extract<BackendMessage, { kind: 'BackendKeyData' }>).secretKey.length
    ).toBe(32)
    expect(messages[10]).toEqual({
      kind: 'NegotiateProtocolVersion',
      newestMinorVersion: 0,
      unrecognizedOptions: ['opt_x'],
    })
    expect(messages[13]).toEqual({
      kind: 'DataRow',
      fields: [Uint8Array.from([0x00, 0x00, 0x00, 0x2a]), null],
    })
    const errMsg = messages[21] as Extract<BackendMessage, { kind: 'ErrorResponse' }>
    expect(errMsg.error).toBeInstanceOf(DatabaseError)
    expect(errMsg.error.constraint).toBe('users_email_key')
    expect(messages[29]).toEqual({ kind: 'ReadyForQuery', status: 'I' })
  })

  it('preserves raw binary >=0x80 and 0x00 bytes via zero-copy BorrowedDataRow', () => {
    const binaryPayload = Uint8Array.from([0x00, 0x80, 0xfe, 0xff, 0x01])
    const borrowedRows: BorrowedDataRow[] = []

    const reader = new FrameReader({
      onMessage: () => {},
      onDataRow: (row) => {
        borrowedRows.push(row)
        expect(row.fieldCount).toBe(3)
        expect(row.getFieldBytes(0)).toEqual(binaryPayload)
        expect(row.getFieldBytes(1)).toBeNull()
        expect(row.getFieldUtf8(2)).toBe('hello')
        // Random backwards access works cleanly too
        expect(row.getField(0)).toEqual({ offset: row.payloadOffset + 6, length: 5 })
        expect(row.getFieldUtf8(1)).toBeNull()
        expect(() => row.getField(-1)).toThrow(RangeError)
        expect(() => row.getField(3)).toThrow(RangeError)
      },
    })

    reader.push(buildDataRowFrame([binaryPayload, null, Buffer.from('hello', 'utf8')]))
    expect(borrowedRows).toHaveLength(1)
  })

  it('rejects oversized, invalid-length, malformed DataRow, and unknown frames before allocation', () => {
    const reader = new FrameReader({ maxMessageSize: 32, onMessage: () => {} })

    const tooLarge = Buffer.alloc(5)
    tooLarge[0] = BackendTag.DataRow
    tooLarge.writeInt32BE(1_000_000_000, 1)
    expect(() => reader.push(tooLarge)).toThrowError(ProtocolError)

    reader.reset()
    const badLen = Buffer.from([BackendTag.ReadyForQuery, 0, 0, 0, 2])
    expect(() => reader.push(badLen)).toThrowError(/INVALID_MESSAGE_LENGTH|length 2/)

    reader.reset()
    const unknown = frame(0x7a, () => {})
    expect(() => reader.push(unknown)).toThrowError(/Unknown PostgreSQL backend message tag/)

    reader.reset()
    const negFields = frame(BackendTag.DataRow, (p) => p.push(i16(-1)))
    expect(() => reader.push(negFields)).toThrowError(/Negative DataRow fieldCount/)

    reader.reset()
    const badColLen = frame(BackendTag.DataRow, (p) => p.push(u16(1), i32(-2)))
    expect(() => reader.push(badColLen)).toThrowError(/Invalid DataRow column length/)

    reader.reset()
    const trailing = frame(BackendTag.DataRow, (p) =>
      p.push(u16(1), i32(1), Buffer.from([0x41, 0x42]))
    )
    expect(() => reader.push(trailing)).toThrowError(/Trailing bytes in DataRow/)

    reader.reset()
    const badReady = frame(BackendTag.ReadyForQuery, (p) => p.push(Buffer.from('X')))
    expect(() => reader.push(badReady)).toThrowError(/Invalid ReadyForQuery status/)
  })

  it('extracts minor protocol version from PG_PROTOCOL(3, minor) in NegotiateProtocolVersion', () => {
    const messages: BackendMessage[] = []
    const reader = new FrameReader({ onMessage: (m) => messages.push(m) })

    reader.push(
      Buffer.concat([
        frame(BackendTag.NegotiateProtocolVersion, (p) => p.push(i32(0x00030000), i32(0))),
        frame(BackendTag.NegotiateProtocolVersion, (p) =>
          p.push(i32(0x00030002), i32(1), cstr('bad_opt'))
        ),
      ])
    )

    expect(messages).toEqual([
      {
        kind: 'NegotiateProtocolVersion',
        newestMinorVersion: 0,
        unrecognizedOptions: [],
      },
      {
        kind: 'NegotiateProtocolVersion',
        newestMinorVersion: 2,
        unrecognizedOptions: ['bad_opt'],
      },
    ])
  })

  it('delivers raw DataRow spans without BorrowedDataRow across split chunks and freezes status frames', () => {
    const messages: BackendMessage[] = []
    const rows: Array<{
      payloadOffset: number
      payloadByteLength: number
      fieldCount: number
      firstByte: number | null
    }> = []
    const reader = new FrameReader({
      onMessage: (m) => messages.push(m),
      onDataRowRaw: (buf, payloadOffset, payloadByteLength, fieldCount) => {
        const colLen = buf.readInt32BE(payloadOffset + 2)
        rows.push({
          payloadOffset,
          payloadByteLength,
          fieldCount,
          firstByte: colLen > 0 ? buf[payloadOffset + 6]! : null,
        })
      },
    })

    const wire = Buffer.concat([
      buildDataRowFrame([Buffer.from([0x2a]), null]),
      frame(BackendTag.ReadyForQuery, (p) => p.push(Buffer.from('T'))),
      frame(BackendTag.ReadyForQuery, (p) => p.push(Buffer.from('E'))),
      frame(BackendTag.ReadyForQuery, (p) => p.push(Buffer.from('I'))),
    ])

    // Split mid-DataRow so both zero-copy and spanning paths are exercised
    reader.push(wire.subarray(0, 8))
    reader.push(wire.subarray(8))

    expect(rows).toEqual([
      {
        payloadOffset: 5,
        payloadByteLength: 11,
        fieldCount: 2,
        firstByte: 0x2a,
      },
    ])
    expect(messages).toEqual([
      { kind: 'ReadyForQuery', status: 'T' },
      { kind: 'ReadyForQuery', status: 'E' },
      { kind: 'ReadyForQuery', status: 'I' },
    ])
    expect(Object.isFrozen(messages[0])).toBe(true)
  })

  it('handles contiguous multi-frame chunks with trailing partials and reset() inside callback', () => {
    const messages: BackendMessage[] = []
    const reader = new FrameReader({
      onMessage: (m) => {
        messages.push(m)
        if (m.kind === 'ParseComplete') {
          reader.reset()
        }
      },
    })

    const cmd24 = 'ABCDEFGHIJKLMNOPQRSTUVWX' // 24 ASCII bytes
    const wire = Buffer.concat([
      frame(BackendTag.CommandComplete, (p) => p.push(cstr(cmd24))),
      frame(BackendTag.CommandComplete, (p) => p.push(cstr('héllo'))),
      frame(BackendTag.CommandComplete, (p) => p.push(Buffer.from('A\0B\0', 'utf8'))),
      frame(BackendTag.ReadyForQuery, (p) => p.push(Buffer.from('I'))),
    ])

    // Push all except final 2 bytes so trailing partial frame buffers after contiguous fast path
    reader.push(wire.subarray(0, wire.length - 2))
    expect(messages).toEqual([
      { kind: 'CommandComplete', text: cmd24 },
      { kind: 'CommandComplete', text: 'héllo' },
      { kind: 'CommandComplete', text: 'A' },
    ])
    reader.push(wire.subarray(wire.length - 2))
    expect(messages.at(-1)).toEqual({ kind: 'ReadyForQuery', status: 'I' })

    // reset() mid-chunk halts parsing of trailing frames in that chunk
    const stopped: BackendMessage[] = []
    messages.length = 0
    const haltReader = new FrameReader({
      onMessage: (m) => {
        stopped.push(m)
        if (m.kind === 'ParseComplete') haltReader.reset()
      },
    })
    haltReader.push(
      Buffer.concat([
        frame(BackendTag.ParseComplete, () => {}),
        frame(BackendTag.ReadyForQuery, (p) => p.push(Buffer.from('I'))),
      ])
    )
    expect(stopped).toEqual([{ kind: 'ParseComplete' }])
  })

  it('supports validateRawDataRow: false while still validating DataRow headers', () => {
    const rawRows: number[] = []
    const reader = new FrameReader({
      onMessage: () => {},
      validateRawDataRow: false,
      onDataRowRaw: (_buf, _off, len) => rawRows.push(len),
    })
    reader.push(buildDataRowFrame([Buffer.from('ok')]))
    expect(rawRows).toEqual([8])

    expect(() => reader.push(frame(BackendTag.DataRow, (p) => p.push(Buffer.from([0]))))).toThrow(
      ProtocolError
    )
    reader.reset()
    expect(() => reader.push(frame(BackendTag.DataRow, (p) => p.push(i16(-1))))).toThrow(
      ProtocolError
    )
  })

  it('rejects oversized BackendKeyData and invalid NegotiateProtocolVersion option counts', () => {
    const reader = new FrameReader({ onMessage: () => {} })

    // 4-byte processId + 257-byte secret key exceeds 260-byte v3.2 upper bound
    expect(() =>
      reader.push(frame(BackendTag.BackendKeyData, (p) => p.push(i32(1), Buffer.alloc(257, 1))))
    ).toThrow(ProtocolError)
    reader.reset()

    // Negative unrecognizedCount
    expect(() =>
      reader.push(frame(BackendTag.NegotiateProtocolVersion, (p) => p.push(i32(2), i32(-1))))
    ).toThrow(ProtocolError)
    reader.reset()

    // unrecognizedCount larger than remaining body bytes
    expect(() =>
      reader.push(
        frame(BackendTag.NegotiateProtocolVersion, (p) => p.push(i32(2), i32(5), cstr('a')))
      )
    ).toThrow(ProtocolError)
  })
})
