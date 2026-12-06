import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import net from 'node:net'
import {
  BackendTag,
  CANCEL_REQUEST_CODE,
  type FieldDescription,
  FrontendTag,
  SSL_REQUEST_CODE,
} from '@pg-neo/protocol'

export interface RecordedFrontendMessage {
  tag: string
  name?: string
  sql?: string
  types?: number[]
  portal?: string
  maxRows?: number
  paramFormats?: number[]
  resultFormats?: number[]
  paramValues?: Array<Uint8Array | null>
}

export interface FakeQueryOutcome {
  fields?: FieldDescription[]
  rows?: Array<Array<Uint8Array | string | null>>
  command?: string
  error?: { code: string; message: string; severity?: string }
  emptyQuery?: boolean
  delayMs?: number
}

export interface FakePgServerOptions {
  authMode?: 'trust' | 'cleartext' | 'md5' | 'scram-sha-256'
  password?: string
  negotiateTo30?: boolean
  parameters?: Record<string, string>
  processId?: number
  secretKey?: Uint8Array
  onQuery?: (ctx: {
    sql: string
    params: Array<Uint8Array | null>
    paramFormats: number[]
    resultFormats: number[]
    statementName?: string | undefined
  }) => FakeQueryOutcome | FakeQueryOutcome[] | Promise<FakeQueryOutcome | FakeQueryOutcome[]>
  onDescribe?: (
    sql: string,
    types: number[]
  ) => {
    paramTypes?: number[]
    fields?: FieldDescription[]
  }
}

export function makePacket(tag: number, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.byteLength)
  out[0] = tag
  out.writeInt32BE(4 + payload.byteLength, 1)
  payload.copy(out, 5)
  return out
}

export function makeEmptyPacket(tag: number): Buffer {
  const out = Buffer.allocUnsafe(5)
  out[0] = tag
  out.writeInt32BE(4, 1)
  return out
}

export function encodeErrorResponse(err: {
  code: string
  message: string
  severity?: string
}): Buffer {
  const parts = [
    Buffer.from(`S${err.severity ?? 'ERROR'}\0`, 'utf8'),
    Buffer.from(`V${err.severity ?? 'ERROR'}\0`, 'utf8'),
    Buffer.from(`C${err.code}\0`, 'utf8'),
    Buffer.from(`M${err.message}\0`, 'utf8'),
    Buffer.from([0]),
  ]
  return makePacket(BackendTag.ErrorResponse, Buffer.concat(parts))
}

export function encodeRowDescription(fields: FieldDescription[]): Buffer {
  const chunks: Buffer[] = [Buffer.allocUnsafe(2)]
  chunks[0]!.writeInt16BE(fields.length, 0)
  for (const f of fields) {
    const nameBuf = Buffer.from(`${f.name}\0`, 'utf8')
    const meta = Buffer.allocUnsafe(18)
    meta.writeInt32BE(f.tableID, 0)
    meta.writeInt16BE(f.columnID, 4)
    meta.writeInt32BE(f.dataTypeID, 6)
    meta.writeInt16BE(f.dataTypeSize, 10)
    meta.writeInt32BE(f.dataTypeModifier, 12)
    meta.writeInt16BE(f.format, 16)
    chunks.push(nameBuf, meta)
  }
  return makePacket(BackendTag.RowDescription, Buffer.concat(chunks))
}

export function encodeDataRow(cols: Array<Uint8Array | string | null>): Buffer {
  const parts: Buffer[] = [Buffer.allocUnsafe(2)]
  parts[0]!.writeInt16BE(cols.length, 0)
  for (const col of cols) {
    const lenBuf = Buffer.allocUnsafe(4)
    if (col === null) {
      lenBuf.writeInt32BE(-1, 0)
      parts.push(lenBuf)
    } else {
      const data = typeof col === 'string' ? Buffer.from(col, 'utf8') : Buffer.from(col)
      lenBuf.writeInt32BE(data.byteLength, 0)
      parts.push(lenBuf, data)
    }
  }
  return makePacket(BackendTag.DataRow, Buffer.concat(parts))
}

export function encodeParameterDescription(oids: number[]): Buffer {
  const buf = Buffer.allocUnsafe(2 + oids.length * 4)
  buf.writeInt16BE(oids.length, 0)
  for (let i = 0; i < oids.length; i++) {
    buf.writeInt32BE(oids[i]!, 2 + i * 4)
  }
  return makePacket(BackendTag.ParameterDescription, buf)
}

function readCString(buf: Buffer, offset: number): [string, number] {
  const nul = buf.indexOf(0, offset)
  if (nul === -1) return [buf.toString('utf8', offset), buf.byteLength]
  return [buf.toString('utf8', offset, nul), nul + 1]
}

export class FakePgServer {
  private server: net.Server
  private readonly sockets = new Set<net.Socket>()
  readonly messages: RecordedFrontendMessage[] = []
  readonly cancelRequests: Array<{ processId: number; secretKey: Buffer }> = []
  port = 0
  totalConnections = 0
  private activeCancelWaiter: (() => void) | undefined
  readonly processId: number
  readonly secretKey: Buffer

  constructor(private readonly options: FakePgServerOptions = {}) {
    this.processId = options.processId ?? 4242
    this.secretKey = Buffer.from(options.secretKey ?? Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]))
    this.server = net.createServer({ noDelay: true }, (socket) => this.handleSocket(socket))
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address()
        if (addr && typeof addr === 'object') {
          this.port = addr.port
        }
        resolve()
      })
    })
    return this.port
  }

  dropConnections(): void {
    for (const sock of this.sockets) {
      sock.destroy()
    }
    this.sockets.clear()
  }

  emitNotice(message: string, severity = 'NOTICE'): void {
    const packet = makePacket(
      BackendTag.NoticeResponse,
      Buffer.concat([
        Buffer.from(`S${severity}\0`, 'utf8'),
        Buffer.from(`M${message}\0`, 'utf8'),
        Buffer.from([0]),
      ])
    )
    for (const sock of this.sockets) {
      sock.write(packet)
    }
  }

  emitNotification(channel: string, payload = '', processId = this.processId): void {
    const pidBuf = Buffer.allocUnsafe(4)
    pidBuf.writeInt32BE(processId, 0)
    const packet = makePacket(
      BackendTag.NotificationResponse,
      Buffer.concat([
        pidBuf,
        Buffer.from(`${channel}\0`, 'utf8'),
        Buffer.from(`${payload}\0`, 'utf8'),
      ])
    )
    for (const sock of this.sockets) {
      sock.write(packet)
    }
  }

  async close(): Promise<void> {
    this.dropConnections()
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve())
    })
  }

  private handleSocket(socket: net.Socket): void {
    this.totalConnections++
    this.sockets.add(socket)
    socket.on('close', () => this.sockets.delete(socket))
    socket.on('error', () => {})

    let buf: Buffer = Buffer.alloc(0)
    let phase: 'startup' | 'auth' | 'ready' = 'startup'
    let txStatus: 'I' | 'T' | 'E' = 'I'
    let authUser = 'postgres'
    const md5Salt = Buffer.from([0x11, 0x22, 0x33, 0x44])
    let scramState:
      | {
          clientFirstBare: string
          serverFirst: string
          salt: Buffer
          iterations: number
        }
      | undefined
    const stmts = new Map<string, { sql: string; types: number[]; fields: FieldDescription[] }>()
    const portals = new Map<
      string,
      {
        stmtName: string
        paramFormats: number[]
        paramValues: Array<Uint8Array | null>
        resultFormats: number[]
        offset: number
        cachedOutcome?: FakeQueryOutcome | undefined
      }
    >()
    let skipUntilSync = false

    const applyTxTransition = (sql: string, ok: boolean) => {
      if (!ok) {
        if (txStatus === 'T') txStatus = 'E'
        return
      }
      const upper = sql.trim().toUpperCase()
      if (upper.startsWith('BEGIN') || upper.startsWith('START TRANSACTION')) {
        if (txStatus === 'I') txStatus = 'T'
      } else if (upper.startsWith('ROLLBACK TO')) {
        if (txStatus === 'E') txStatus = 'T'
      } else if (upper.startsWith('COMMIT') || upper === 'END' || upper.startsWith('ROLLBACK')) {
        txStatus = 'I'
      }
    }

    const resolveAbortedCommitOutcome = (
      sql: string,
      outcome: FakeQueryOutcome
    ): FakeQueryOutcome => {
      if (
        !outcome.error &&
        txStatus === 'E' &&
        /^\s*(COMMIT|END)(?:\s+TRANSACTION|\s+WORK)?\s*;?\s*$/i.test(sql)
      ) {
        return { ...outcome, fields: [], rows: [], command: 'ROLLBACK' }
      }
      return outcome
    }

    const sendStartupFinish = () => {
      const out: Buffer[] = []
      const params: Record<string, string> = {
        server_version: '16.4',
        client_encoding: 'UTF8',
        TimeZone: 'UTC',
        ...this.options.parameters,
      }
      for (const [k, v] of Object.entries(params)) {
        out.push(makePacket(BackendTag.ParameterStatus, Buffer.from(`${k}\0${v}\0`, 'utf8')))
      }
      const bkd = Buffer.allocUnsafe(4 + this.secretKey.byteLength)
      bkd.writeInt32BE(this.processId, 0)
      this.secretKey.copy(bkd, 4)
      out.push(makePacket(BackendTag.BackendKeyData, bkd))
      out.push(makePacket(BackendTag.ReadyForQuery, Buffer.from('I')))
      socket.write(Buffer.concat(out))
      phase = 'ready'
    }

    const sendOutcome = async (
      outcome: FakeQueryOutcome,
      resultFormats: number[],
      emitRowDescription: boolean
    ) => {
      if (outcome.delayMs && outcome.delayMs > 0) {
        const cancelled = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => {
            this.activeCancelWaiter = undefined
            resolve(false)
          }, outcome.delayMs)
          timer.unref?.()
          this.activeCancelWaiter = () => {
            clearTimeout(timer)
            resolve(true)
          }
        })
        if (cancelled) {
          socket.write(
            encodeErrorResponse({
              code: '57014',
              message: 'canceling statement due to user request',
            })
          )
          return false
        }
      }

      if (outcome.error) {
        socket.write(encodeErrorResponse(outcome.error))
        return false
      }
      if (outcome.emptyQuery) {
        socket.write(makeEmptyPacket(BackendTag.EmptyQueryResponse))
        return true
      }

      const chunks: Buffer[] = []
      const fields = outcome.fields ?? []
      const formattedFields = fields.map((f, i) => ({
        ...f,
        format: (resultFormats[i] ?? resultFormats[0] ?? f.format) as 0 | 1,
      }))
      if (emitRowDescription && formattedFields.length > 0) {
        chunks.push(encodeRowDescription(formattedFields))
      }
      for (const row of outcome.rows ?? []) {
        chunks.push(encodeDataRow(row))
      }
      const cmd = outcome.command ?? `SELECT ${(outcome.rows ?? []).length}`
      chunks.push(makePacket(BackendTag.CommandComplete, Buffer.from(`${cmd}\0`, 'utf8')))
      socket.write(Buffer.concat(chunks))
      return true
    }

    const processBuffer = async () => {
      while (buf.byteLength > 0) {
        if (phase === 'startup') {
          if (buf.byteLength < 8) return
          const len = buf.readInt32BE(0)
          if (buf.byteLength < len) return
          const code = buf.readInt32BE(4)
          const payload = buf.subarray(8, len)
          buf = buf.subarray(len)

          if (code === SSL_REQUEST_CODE) {
            socket.write(Buffer.from('N'))
            continue
          }
          if (code === CANCEL_REQUEST_CODE) {
            const pid = payload.readInt32BE(0)
            const key = Buffer.from(payload.subarray(4))
            this.cancelRequests.push({ processId: pid, secretKey: key })
            this.activeCancelWaiter?.()
            socket.end()
            return
          }

          // Parse startup params
          let off = 0
          while (off < payload.byteLength) {
            const [k, next1] = readCString(payload, off)
            if (k === '') break
            const [v, next2] = readCString(payload, next1)
            if (k === 'user') authUser = v
            off = next2
          }

          if (code === 0x00030002 && this.options.negotiateTo30) {
            const neg = Buffer.allocUnsafe(8)
            neg.writeInt32BE(0x00030000, 0)
            neg.writeInt32BE(0, 4)
            socket.write(makePacket(BackendTag.NegotiateProtocolVersion, neg))
          }

          const authMode = this.options.authMode ?? 'trust'
          if (authMode === 'trust') {
            const ok = Buffer.allocUnsafe(4)
            ok.writeInt32BE(0, 0)
            socket.write(makePacket(BackendTag.Authentication, ok))
            sendStartupFinish()
          } else if (authMode === 'cleartext') {
            const req = Buffer.allocUnsafe(4)
            req.writeInt32BE(3, 0)
            socket.write(makePacket(BackendTag.Authentication, req))
            phase = 'auth'
          } else if (authMode === 'md5') {
            const req = Buffer.allocUnsafe(8)
            req.writeInt32BE(5, 0)
            md5Salt.copy(req, 4)
            socket.write(makePacket(BackendTag.Authentication, req))
            phase = 'auth'
          } else if (authMode === 'scram-sha-256') {
            const header = Buffer.allocUnsafe(4)
            header.writeInt32BE(10, 0)
            const mechs = Buffer.from('SCRAM-SHA-256\0\0', 'utf8')
            socket.write(makePacket(BackendTag.Authentication, Buffer.concat([header, mechs])))
            phase = 'auth'
          }
          continue
        }

        // Standard tagged frontend message
        if (buf.byteLength < 5) return
        const tag = buf[0]!
        const len = buf.readInt32BE(1)
        const total = 1 + len
        if (buf.byteLength < total) return
        const payload = buf.subarray(5, total)
        buf = buf.subarray(total)

        if (phase === 'auth' && tag === FrontendTag.Password) {
          const authMode = this.options.authMode ?? 'trust'
          const expectedPassword = this.options.password ?? 'postgres'

          if (authMode === 'cleartext') {
            const [pw] = readCString(payload, 0)
            if (pw === expectedPassword) {
              const ok = Buffer.allocUnsafe(4)
              ok.writeInt32BE(0, 0)
              socket.write(makePacket(BackendTag.Authentication, ok))
              sendStartupFinish()
            } else {
              socket.write(
                encodeErrorResponse({
                  code: '28P01',
                  message: `password authentication failed for user "${authUser}"`,
                  severity: 'FATAL',
                })
              )
            }
          } else if (authMode === 'md5') {
            const [pw] = readCString(payload, 0)
            const inner = createHash('md5')
              .update(expectedPassword + authUser)
              .digest('hex')
            const expected = `md5${createHash('md5')
              .update(Buffer.concat([Buffer.from(inner, 'utf8'), md5Salt]))
              .digest('hex')}`
            if (pw === expected) {
              const ok = Buffer.allocUnsafe(4)
              ok.writeInt32BE(0, 0)
              socket.write(makePacket(BackendTag.Authentication, ok))
              sendStartupFinish()
            } else {
              socket.write(
                encodeErrorResponse({
                  code: '28P01',
                  message: 'md5 authentication failed',
                  severity: 'FATAL',
                })
              )
            }
          } else if (authMode === 'scram-sha-256') {
            if (!scramState) {
              // Initial response
              const [_mech, next] = readCString(payload, 0)
              const dataLen = payload.readInt32BE(next)
              const clientFirst = payload.subarray(next + 4, next + 4 + dataLen).toString('utf8')
              const clientFirstBare = clientFirst.replace(/^[^,]*,,/, '')
              const rAttr = clientFirstBare.split(',').find((p) => p.startsWith('r='))!
              const clientNonce = rAttr.slice(2)
              const serverNonce = `${clientNonce}srv123`
              const salt = randomBytes(16)
              const serverFirst = `r=${serverNonce},s=${salt.toString('base64')},i=4096`
              scramState = {
                clientFirstBare,
                serverFirst,
                salt,
                iterations: 4096,
              }
              const hdr = Buffer.allocUnsafe(4)
              hdr.writeInt32BE(11, 0)
              socket.write(
                makePacket(
                  BackendTag.Authentication,
                  Buffer.concat([hdr, Buffer.from(serverFirst, 'utf8')])
                )
              )
            } else {
              const clientFinal = payload.toString('utf8')
              const withoutProof = clientFinal.replace(/,p=[^,]+$/, '')
              const salted = pbkdf2Sync(
                Buffer.from(expectedPassword.normalize('NFKC'), 'utf8'),
                scramState.salt,
                scramState.iterations,
                32,
                'sha256'
              )
              const serverKey = createHmac('sha256', salted).update('Server Key').digest()
              const authMsg = `${scramState.clientFirstBare},${scramState.serverFirst},${withoutProof}`
              const serverSig = createHmac('sha256', serverKey).update(authMsg).digest('base64')

              const clientKey = createHmac('sha256', salted).update('Client Key').digest()
              const storedKey = createHash('sha256').update(clientKey).digest()
              const clientSig = createHmac('sha256', storedKey).update(authMsg).digest()
              const expectedProof = Buffer.allocUnsafe(32)
              for (let i = 0; i < 32; i++) {
                expectedProof[i] = clientKey[i]! ^ clientSig[i]!
              }
              const suppliedProofB64 = clientFinal.split(',p=')[1]
              if (suppliedProofB64 === expectedProof.toString('base64')) {
                const finHdr = Buffer.allocUnsafe(4)
                finHdr.writeInt32BE(12, 0)
                const okHdr = Buffer.allocUnsafe(4)
                okHdr.writeInt32BE(0, 0)
                socket.write(
                  Buffer.concat([
                    makePacket(
                      BackendTag.Authentication,
                      Buffer.concat([finHdr, Buffer.from(`v=${serverSig}`, 'utf8')])
                    ),
                    makePacket(BackendTag.Authentication, okHdr),
                  ])
                )
                sendStartupFinish()
              } else {
                socket.write(
                  encodeErrorResponse({
                    code: '28P01',
                    message: 'SCRAM authentication failed',
                    severity: 'FATAL',
                  })
                )
              }
            }
          }
          continue
        }

        if (tag === FrontendTag.Terminate) {
          this.messages.push({ tag: 'X' })
          socket.end()
          return
        }

        if (tag === FrontendTag.Sync) {
          this.messages.push({ tag: 'S' })
          skipUntilSync = false
          portals.clear()
          socket.write(makePacket(BackendTag.ReadyForQuery, Buffer.from(txStatus)))
          continue
        }

        if (skipUntilSync) {
          continue
        }

        if (tag === FrontendTag.Flush) {
          this.messages.push({ tag: 'H' })
          continue
        }

        if (tag === FrontendTag.Query) {
          const [sql] = readCString(payload, 0)
          this.messages.push({ tag: 'Q', sql })
          const rawOutcome = this.options.onQuery
            ? await this.options.onQuery({
                sql,
                params: [],
                paramFormats: [],
                resultFormats: [0],
              })
            : { fields: [], rows: [], command: 'SELECT 0' }
          const outcomes = Array.isArray(rawOutcome) ? rawOutcome : [rawOutcome]
          let ok = true
          for (const outcome of outcomes) {
            ok = await sendOutcome(resolveAbortedCommitOutcome(sql, outcome), [0], true)
            if (!ok) break
          }
          applyTxTransition(sql, ok)
          socket.write(makePacket(BackendTag.ReadyForQuery, Buffer.from(txStatus)))
        } else if (tag === FrontendTag.Parse) {
          const [name, o1] = readCString(payload, 0)
          const [sql, o2] = readCString(payload, o1)
          const count = payload.readInt16BE(o2)
          const types: number[] = []
          for (let i = 0; i < count; i++) {
            types.push(payload.readInt32BE(o2 + 2 + i * 4))
          }
          this.messages.push({ tag: 'P', name, sql, types })
          stmts.set(name, { sql, types, fields: [] })
          socket.write(makeEmptyPacket(BackendTag.ParseComplete))
        } else if (tag === FrontendTag.Describe) {
          const kind = String.fromCharCode(payload[0]!)
          const [name] = readCString(payload, 1)
          this.messages.push({ tag: 'D', name, sql: kind })
          if (kind === 'P') {
            const p = portals.get(name)
            const stmt = p ? stmts.get(p.stmtName) : undefined
            const described = this.options.onDescribe?.(stmt?.sql ?? '', stmt?.types ?? [])
            const fields = described?.fields ?? stmt?.fields ?? []
            const formattedFields = fields.map((f, i) => ({
              ...f,
              format: (p?.resultFormats[i] ?? p?.resultFormats[0] ?? f.format) as 0 | 1,
            }))
            if (formattedFields.length > 0) {
              socket.write(encodeRowDescription(formattedFields))
            } else {
              socket.write(makeEmptyPacket(BackendTag.NoData))
            }
          } else {
            const stmt = stmts.get(name)
            const described = this.options.onDescribe?.(stmt?.sql ?? '', stmt?.types ?? [])
            const pTypes = described?.paramTypes ?? stmt?.types ?? []
            const fields = described?.fields ?? []
            if (stmt && fields.length > 0) {
              stmt.fields = fields
            }
            socket.write(encodeParameterDescription(pTypes))
            if (fields.length > 0) {
              socket.write(encodeRowDescription(fields.map((f) => ({ ...f, format: 0 as const }))))
            } else {
              socket.write(makeEmptyPacket(BackendTag.NoData))
            }
          }
        } else if (tag === FrontendTag.Bind) {
          const [portal, o1] = readCString(payload, 0)
          const [stmtName, o2] = readCString(payload, o1)
          let off = o2
          const pFmtCount = payload.readInt16BE(off)
          off += 2
          const paramFormats: number[] = []
          for (let i = 0; i < pFmtCount; i++) {
            paramFormats.push(payload.readInt16BE(off))
            off += 2
          }
          const pValCount = payload.readInt16BE(off)
          off += 2
          const paramValues: Array<Uint8Array | null> = []
          for (let i = 0; i < pValCount; i++) {
            const pLen = payload.readInt32BE(off)
            off += 4
            if (pLen === -1) {
              paramValues.push(null)
            } else {
              paramValues.push(Buffer.from(payload.subarray(off, off + pLen)))
              off += pLen
            }
          }
          const rFmtCount = payload.readInt16BE(off)
          off += 2
          const resultFormats: number[] = []
          for (let i = 0; i < rFmtCount; i++) {
            resultFormats.push(payload.readInt16BE(off))
            off += 2
          }
          this.messages.push({
            tag: 'B',
            portal,
            name: stmtName,
            paramFormats,
            paramValues,
            resultFormats,
          })
          portals.set(portal, {
            stmtName,
            paramFormats,
            paramValues,
            resultFormats,
            offset: 0,
          })
          socket.write(makeEmptyPacket(BackendTag.BindComplete))
        } else if (tag === FrontendTag.Execute) {
          const [portal, o1] = readCString(payload, 0)
          const maxRows = payload.byteLength >= o1 + 4 ? payload.readInt32BE(o1) : 0
          this.messages.push({ tag: 'E', portal, maxRows })
          const p = portals.get(portal)
          const stmt = p ? stmts.get(p.stmtName) : undefined
          let outcome: FakeQueryOutcome
          if (p?.cachedOutcome !== undefined) {
            outcome = p.cachedOutcome
          } else {
            const raw = this.options.onQuery
              ? await this.options.onQuery({
                  sql: stmt?.sql ?? '',
                  params: p?.paramValues ?? [],
                  paramFormats: p?.paramFormats ?? [],
                  resultFormats: p?.resultFormats ?? [0],
                  statementName: p?.stmtName,
                })
              : { fields: [], rows: [], command: 'SELECT 0' }
            outcome = Array.isArray(raw)
              ? (raw[0] ?? { fields: [], rows: [], command: 'SELECT 0' })
              : raw
            if (p !== undefined) {
              p.cachedOutcome = outcome
            }
          }

          if (
            maxRows > 0 &&
            p !== undefined &&
            !outcome.error &&
            !outcome.emptyQuery &&
            !(outcome.delayMs && outcome.delayMs > 0)
          ) {
            const allRows = outcome.rows ?? []
            const slice = allRows.slice(p.offset, p.offset + maxRows)
            p.offset += slice.length
            const moreRemaining = p.offset < allRows.length
            const chunks: Buffer[] = slice.map((row) => encodeDataRow(row))
            if (moreRemaining) {
              chunks.push(makeEmptyPacket(BackendTag.PortalSuspended))
            } else {
              const cmd = outcome.command ?? `SELECT ${slice.length}`
              chunks.push(makePacket(BackendTag.CommandComplete, Buffer.from(`${cmd}\0`, 'utf8')))
            }
            socket.write(Buffer.concat(chunks))
            applyTxTransition(stmt?.sql ?? '', true)
          } else {
            const effectiveOutcome = resolveAbortedCommitOutcome(stmt?.sql ?? '', outcome)
            const ok = await sendOutcome(effectiveOutcome, p?.resultFormats ?? [0], false)
            applyTxTransition(stmt?.sql ?? '', ok)
            if (!ok) {
              skipUntilSync = true
            }
          }
        } else if (tag === FrontendTag.Close) {
          const kind = String.fromCharCode(payload[0]!)
          const [name] = readCString(payload, 1)
          this.messages.push({ tag: 'C', name, sql: kind })
          if (kind === 'S') stmts.delete(name)
          else portals.delete(name)
          socket.write(makeEmptyPacket(BackendTag.CloseComplete))
        }
      }
    }

    let processing = Promise.resolve()
    socket.on('data', (chunk: Buffer) => {
      buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk])
      processing = processing.then(() => processBuffer())
    })
  }
}
