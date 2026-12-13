import { describe, expect, it } from 'vitest'
import {
  CANCEL_REQUEST_CODE,
  decodeProtocolVersion,
  encodeParseBindDescribeExecuteSync,
  encodeProtocolVersion,
  FrontendTag,
  MessageEncoder,
  PROTOCOL_VERSION_3_0,
  PROTOCOL_VERSION_3_2,
  SSL_REQUEST_CODE,
} from '../src/index.js'

describe('protocol-version helpers', () => {
  it('encodes and decodes protocol versions and rejects negatives', () => {
    expect(encodeProtocolVersion(3, 0)).toBe(PROTOCOL_VERSION_3_0)
    expect(encodeProtocolVersion(3, 2)).toBe(PROTOCOL_VERSION_3_2)
    expect(decodeProtocolVersion(PROTOCOL_VERSION_3_2)).toEqual({ major: 3, minor: 2 })
    expect(() => encodeProtocolVersion(-1, 0)).toThrow(RangeError)
    expect(() => encodeProtocolVersion(3, 1.5)).toThrow(RangeError)
  })
})

describe('MessageEncoder', () => {
  it('encodes startup (3.0 & 3.2), sslRequest, and variable-length cancelRequest', () => {
    const encoder = new MessageEncoder()

    const startup = encoder
      .begin()
      .startup({ user: 'alice', database: 'app', optional: undefined }, PROTOCOL_VERSION_3_2)
      .flush()
    expect(startup.readInt32BE(0)).toBe(startup.length)
    expect(startup.readUInt32BE(4)).toBe(PROTOCOL_VERSION_3_2)
    expect(startup.subarray(8).toString('utf8')).toBe('user\0alice\0database\0app\0\0')

    const ssl = encoder.sslRequest().flush()
    expect(ssl.readInt32BE(0)).toBe(8)
    expect(ssl.readInt32BE(4)).toBe(SSL_REQUEST_CODE)

    const cancel4 = encoder.cancelRequest(42, Uint8Array.from([1, 2, 3, 4])).flush()
    expect(cancel4.readInt32BE(0)).toBe(16)
    expect(cancel4.readInt32BE(4)).toBe(CANCEL_REQUEST_CODE)
    expect(cancel4.readInt32BE(8)).toBe(42)
    expect([...cancel4.subarray(12)]).toEqual([1, 2, 3, 4])

    const key32 = Uint8Array.from({ length: 32 }, (_, i) => i)
    const cancel32 = encoder.cancelRequest(99, key32).flush()
    expect(cancel32.readInt32BE(0)).toBe(44)
    expect(cancel32.readInt32BE(4)).toBe(CANCEL_REQUEST_CODE)
    expect(cancel32.readInt32BE(8)).toBe(99)
    expect(Buffer.compare(cancel32.subarray(12), Buffer.from(key32))).toBe(0)
  })

  it('encodes auth, simple query, control, and copy messages', () => {
    const encoder = new MessageEncoder()

    const pw = encoder.password('secret').flush()
    expect(pw[0]).toBe(FrontendTag.Password)
    expect(pw.subarray(5).toString('utf8')).toBe('secret\0')

    const saslInitNoData = encoder.saslInitialResponse('SCRAM-SHA-256').flush()
    expect(saslInitNoData[0]).toBe(FrontendTag.Password)
    expect(saslInitNoData.subarray(5, 19).toString('utf8')).toBe('SCRAM-SHA-256\0')
    expect(saslInitNoData.readInt32BE(19)).toBe(-1)

    const saslInitStr = encoder.saslInitialResponse('SCRAM-SHA-256', 'n,,n=u,r=1').flush()
    expect(saslInitStr.readInt32BE(19)).toBe(10)

    const saslInitBytes = encoder.saslInitialResponse('SCRAM-SHA-256', Uint8Array.from([])).flush()
    expect(saslInitBytes.readInt32BE(19)).toBe(0)

    const saslResp = encoder.saslResponse(Uint8Array.from([0x41, 0x42])).flush()
    expect(saslResp.readInt32BE(1)).toBe(6)
    expect(saslResp.subarray(5).toString('utf8')).toBe('AB')

    const saslRespStr = encoder.saslResponse('XY').flush()
    expect(saslRespStr.subarray(5).toString('utf8')).toBe('XY')

    const q = encoder.query('SELECT 1').flush()
    expect(q[0]).toBe(FrontendTag.Query)
    expect(q.subarray(5).toString('utf8')).toBe('SELECT 1\0')

    const ctrl = encoder
      .begin()
      .describe('S', 's1')
      .execute('p1', 10)
      .close('P', 'p1')
      .flushMessage()
      .sync()
      .terminate()
      .flush()
    expect(ctrl[0]).toBe(FrontendTag.Describe)

    const copyHeader = encoder.copyDataHeader(3).flush()
    expect(copyHeader[0]).toBe(FrontendTag.CopyData)
    expect(copyHeader.readInt32BE(1)).toBe(7)

    const copyChunk = encoder
      .begin()
      .copyData(Uint8Array.from([10, 20, 30]))
      .copyDone()
      .copyFail('abort copy')
      .flush()
    expect(copyChunk[0]).toBe(FrontendTag.CopyData)
    expect(copyChunk.readInt32BE(1)).toBe(7)
    expect([...copyChunk.subarray(5, 8)]).toEqual([10, 20, 30])
  })

  it('frames Parse+Bind+Describe+Execute+Sync in one buffer with binary & null values', () => {
    const encoder = new MessageEncoder()
    const binParam = Uint8Array.from([0x00, 0x80, 0xff])
    const buf = encodeParseBindDescribeExecuteSync(
      encoder,
      { name: 'st1', query: 'SELECT $1, $2, $3', types: [23, 17, 25] },
      {
        portal: 'pt1',
        statement: 'st1',
        paramFormats: [0, 1, 0],
        values: ['42', binParam, null],
        resultFormats: [1],
      },
      50
    )

    let pos = 0
    const tags: number[] = []
    while (pos < buf.length) {
      tags.push(buf[pos]!)
      const len = buf.readInt32BE(pos + 1)
      pos += 1 + len
    }
    expect(pos).toBe(buf.length)
    expect(tags).toEqual([
      FrontendTag.Parse,
      FrontendTag.Bind,
      FrontendTag.Describe,
      FrontendTag.Execute,
      FrontendTag.Sync,
    ])
  })

  it('frames multibyte strings across the short-string threshold, query, bind, unnamed Execute, and Sync', () => {
    const encoder = new MessageEncoder({ slabSize: 64 })
    for (const text of [
      '',
      'é',
      '€'.repeat(1024),
      '🎉'.repeat(512),
      'x'.repeat(1025),
      '€'.repeat(1025),
    ]) {
      const utf8 = Buffer.from(text, 'utf8')

      const simpleQuery = encoder.query(text).flush()
      expect(simpleQuery[0]).toBe(FrontendTag.Query)
      expect(simpleQuery.readInt32BE(1)).toBe(simpleQuery.length - 1)
      expect(simpleQuery.subarray(5, 5 + utf8.length)).toEqual(utf8)
      expect(simpleQuery.length).toBe(5 + utf8.length + 1)

      const parse = encoder.parse({ name: 's', query: text }).flush()
      expect(parse.readInt32BE(1)).toBe(parse.length - 1)
      // 'P' len "s\0" query\0 int16(0 types)
      expect(parse.subarray(7, 7 + utf8.length)).toEqual(utf8)
      expect(parse.length).toBe(7 + utf8.length + 1 + 2)

      const bind = encoder
        .bind({ statement: 's', paramFormats: [0, 1], values: [text, Buffer.from([1, 2])] })
        .flush()
      expect(bind.readInt32BE(1)).toBe(bind.length - 1)
      // 'B' len "\0" "s\0" int16(2) int16(0) int16(1) int16(2) int32(len) value int32(2) 0x01 0x02 int16(0)
      expect(bind.readInt32BE(16)).toBe(utf8.length)
      expect(bind.subarray(20, 20 + utf8.length)).toEqual(utf8)
      expect(bind.length).toBe(20 + utf8.length + 6 + 2)
    }

    expect([...encoder.execute().sync().flush()]).toEqual([
      FrontendTag.Execute,
      0,
      0,
      0,
      9,
      0,
      0,
      0,
      0,
      0,
      FrontendTag.Sync,
      0,
      0,
      0,
      4,
    ])
  })

  it('keeps previously flushed slices immutable when slab rotates or grows and shrinks', () => {
    const encoder = new MessageEncoder({ slabSize: 64, maxRetainedSize: 128 })

    const first = encoder.query('SELECT 1').flush()
    const firstSnapshot = Buffer.from(first)

    const second = encoder.query('SELECT 2').flush()
    const secondSnapshot = Buffer.from(second)

    // Trigger slab rotation with a frame larger than remaining slab, then larger than maxRetainedSize
    const bigSql = `SELECT '${'x'.repeat(200)}'`
    const big = encoder.query(bigSql).flush()
    expect(big.length).toBeGreaterThan(200)

    const afterShrink = encoder.query('SELECT 3').flush()
    expect(afterShrink.subarray(5).toString('utf8')).toBe('SELECT 3\0')

    // Previously flushed buffers must remain untouched
    expect(Buffer.compare(first, firstSnapshot)).toBe(0)
    expect(Buffer.compare(second, secondSnapshot)).toBe(0)
  })

  it('encodes >32,767 parameters with unsigned counts after slab compaction and rejects >65,535', () => {
    const encoder = new MessageEncoder({ slabSize: 256 })
    // Advance frameStart so ensureCapacity compacts during large parse/bind writes.
    encoder.query('SELECT 1').flush()

    const count = 40_000
    const sql = 'SELECT 1'
    const types = new Array<number>(count).fill(23)
    const parseBuf = encoder.parse({ name: 'big_stmt', query: sql, types }).flush()
    expect(parseBuf[0]).toBe(FrontendTag.Parse)
    expect(parseBuf.readInt32BE(1)).toBe(parseBuf.byteLength - 1)
    const afterSql = 1 + 4 + 'big_stmt\0'.length + `${sql}\0`.length
    expect(parseBuf.readUInt16BE(afterSql)).toBe(count)

    const formats = new Array<0 | 1>(count).fill(0)
    const values = new Array<null>(count).fill(null)
    const bindBuf = encoder
      .bind({
        portal: '',
        statement: 'big_stmt',
        paramFormats: formats,
        values,
        resultFormats: [],
      })
      .flush()
    expect(bindBuf[0]).toBe(FrontendTag.Bind)
    expect(bindBuf.readInt32BE(1)).toBe(bindBuf.byteLength - 1)
    const afterStmt = 1 + 4 + 1 + 'big_stmt\0'.length
    expect(bindBuf.readUInt16BE(afterStmt)).toBe(count)

    const tooManyTypes = new Array<number>(65_536).fill(23)
    expect(() =>
      encoder.parse({ name: 'too_big', query: 'SELECT 1', types: tooManyTypes })
    ).toThrow(RangeError)
    encoder.reset()

    const tooManyFormats = new Array<0 | 1>(65_536).fill(0)
    expect(() =>
      encoder.bind({
        portal: '',
        statement: 's1',
        paramFormats: tooManyFormats,
        values: [],
        resultFormats: [],
      })
    ).toThrow(RangeError)
  })
})
