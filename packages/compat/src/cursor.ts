import { EventEmitter } from 'node:events'
import { DatabaseError, type FieldDescription } from '@pg-neo/protocol'
import { resolveParamOids, type WireFormat } from '@pg-neo/types'
import { Cursor as PgNextCursor, type RawBatchConnection } from 'pg-neo'
import { Result, toCompatField } from './result.js'
import type { CompatWireConnection, Submittable } from './submittable.js'
import { buildCompatTypeRegistry, type CustomTypesConfig, type TypeOverrides } from './types.js'
import { decodeCompatRow, toCallbackOrPromise, toError } from './utils.js'

export interface CursorConfig {
  rowMode?: 'array' | undefined
  types?: CustomTypesConfig | TypeOverrides | undefined
  binary?: boolean | undefined
  batchSize?: number | undefined
}

export type CursorCallback<T = Record<string, unknown>> = (
  err: Error | null,
  rows: T[],
  result: Result<T>
) => void

export type CursorCloseCallback = (err?: Error | null) => void

/**
 * `pg-cursor` compatible portal cursor backed by native `pg-neo` `Cursor` when
 * submitted through `Client.query(cursor)` / `Pool.query(cursor)`, with a direct
 * `CompatWireConnection` fallback for manual `Submittable` invocation.
 */
export class Cursor<T = Record<string, unknown>>
  extends EventEmitter
  implements Submittable, AsyncIterable<T>, AsyncDisposable
{
  readonly text: string
  readonly values: readonly unknown[]
  readonly config: CursorConfig

  private nativeCursor: PgNextCursor<T> | undefined
  private wireConn: CompatWireConnection | undefined
  private wireReading = false
  private wireExhausted = false
  private wireClosed = false
  private wireInitialized = false
  private wireFields: readonly FieldDescription[] = []
  private wirePendingRows: T[] = []
  private wirePendingRead:
    | { resolve: (rows: T[]) => void; reject: (err: unknown) => void }
    | undefined
  private wirePendingClose: { resolve: () => void; reject: (err: unknown) => void } | undefined
  private wirePendingError: Error | undefined
  private wireTerminalError: Error | undefined

  private pendingAttach: Promise<void> | undefined
  private resolveAttach: (() => void) | undefined
  private rejectAttach: ((err: unknown) => void) | undefined
  private activeOperation = false
  private closed = false

  constructor(text: string, values: readonly unknown[] = [], config: CursorConfig = {}) {
    super()
    this.text = text
    this.values = values
    this.config = config
  }

  /** @internal Marks the cursor as awaiting async pool checkout before running reads/closes. */
  _markPendingAttach(): void {
    if (
      this.pendingAttach !== undefined ||
      this.nativeCursor !== undefined ||
      this.wireConn !== undefined
    ) {
      return
    }
    this.pendingAttach = new Promise<void>((resolve, reject) => {
      this.resolveAttach = resolve
      this.rejectAttach = reject
    })
    // Prevent spurious Node UnhandledRejection when QueryStream rejects via emit('error')
    // before anyone calls cursor.read() or cursor.close().
    this.pendingAttach.catch(() => undefined)
  }

  /** @internal Fails pending pool checkout attachment cleanly. */
  _failAttach(error: unknown): void {
    if (this.rejectAttach !== undefined) {
      const reject = this.rejectAttach
      this.resolveAttach = undefined
      this.rejectAttach = undefined
      this.pendingAttach = undefined
      reject(error)
    }
  }

  /** @internal Attaches to native `pg-neo` `Connection` via `PgNextCursor`. */
  _attachConnection(
    conn: RawBatchConnection,
    clientTypes?: CustomTypesConfig | TypeOverrides
  ): void {
    const registry = buildCompatTypeRegistry(this.config.types ?? clientTypes)
    this.nativeCursor = new PgNextCursor<T>(conn, this.text, this.values, {
      rowMode: this.config.rowMode,
      binaryMode: this.config.binary,
      types: registry,
      batchSize: this.config.batchSize,
    })
    this.resolvePendingAttach()
  }

  /** `Submittable.submit` entrypoint for direct `CompatWireConnection` usage. */
  submit(connection: CompatWireConnection): void {
    this.submitOnWireConnection(connection)
    this.resolvePendingAttach()
  }

  private submitOnWireConnection(connection: CompatWireConnection): void {
    this.wireConn = connection
    this.attachWireRowHandlers(connection)
    this.attachWireCompletionHandlers(connection)
    this.attachWireErrorHandler(connection)
    this.attachWireReadyHandler(connection)
  }

  private attachWireRowHandlers(connection: CompatWireConnection): void {
    const registry = buildCompatTypeRegistry(this.config.types)
    const rowMode = this.config.rowMode

    connection.on('rowDescription', (msg: { fields: readonly FieldDescription[] }) => {
      this.wireFields = msg.fields
    })
    connection.on('noData', () => {
      this.wireFields = []
    })
    connection.on('dataRow', (msg: { fields: readonly (string | Buffer | null)[] }) => {
      this.wirePendingRows.push(
        decodeCompatRow<T>({
          fields: this.wireFields,
          rawFields: msg.fields,
          registry,
          rowMode,
        })
      )
    })
    connection.on('portalSuspended', () => {
      this.wireReading = false
      const pending = this.wirePendingRead
      if (pending !== undefined) {
        const rows = this.wirePendingRows
        this.wirePendingRows = []
        this.wirePendingRead = undefined
        pending.resolve(rows)
      }
    })
  }

  private attachWireCompletionHandlers(connection: CompatWireConnection): void {
    const markExhausted = () => {
      this.wireExhausted = true
      connection.close({ type: 'P', name: '' })
      connection.sync()
    }
    connection.on('commandComplete', markExhausted)
    connection.on('emptyQuery', markExhausted)
  }

  private attachWireErrorHandler(connection: CompatWireConnection): void {
    connection.on('error', (err: Error) => {
      this.wirePendingError ??= err
      this.wireTerminalError ??= this.wirePendingError
      const isFatal =
        err instanceof DatabaseError &&
        (err.severityNonLocalized === 'FATAL' || err.severity === 'FATAL')
      const isTransportErr = !(err instanceof DatabaseError)
      if (isFatal || isTransportErr) {
        this.finalizeWireError(this.wireTerminalError)
        return
      }
      connection.sync()
    })
  }

  private attachWireReadyHandler(connection: CompatWireConnection): void {
    connection.on('readyForQuery', () => {
      this.wireClosed = true
      this.closed = true
      this.wireReading = false
      const err = this.wirePendingError
      this.wirePendingError = undefined
      if (err !== undefined) {
        this.wireTerminalError ??= err
        if (this.wirePendingRead !== undefined) {
          const pending = this.wirePendingRead
          this.wirePendingRead = undefined
          pending.reject(err)
        }
        if (this.wirePendingClose !== undefined) {
          const pending = this.wirePendingClose
          this.wirePendingClose = undefined
          pending.resolve()
        }
        if (this.listenerCount('error') > 0) {
          this.emit('error', err)
        }
        return
      }
      if (this.wirePendingRead !== undefined) {
        const pending = this.wirePendingRead
        const rows = this.wirePendingRows
        this.wirePendingRows = []
        this.wirePendingRead = undefined
        pending.resolve(rows)
      }
      if (this.wirePendingClose !== undefined) {
        const pending = this.wirePendingClose
        this.wirePendingClose = undefined
        pending.resolve()
      }
      this.emit('end')
    })
  }

  private resolvePendingAttach(): void {
    if (this.resolveAttach === undefined) {
      return
    }
    const resolve = this.resolveAttach
    this.resolveAttach = undefined
    this.rejectAttach = undefined
    this.pendingAttach = undefined
    resolve()
  }

  private finalizeWireError(err: Error): void {
    this.wireTerminalError ??= err
    this.wireClosed = true
    this.closed = true
    this.wireReading = false
    const hadPendingRead = this.wirePendingRead !== undefined
    if (this.wirePendingRead !== undefined) {
      const pending = this.wirePendingRead
      this.wirePendingRead = undefined
      pending.reject(this.wireTerminalError)
    }
    if (this.wirePendingClose !== undefined) {
      const pending = this.wirePendingClose
      this.wirePendingClose = undefined
      pending.resolve()
    }
    if (!hadPendingRead && this.listenerCount('error') > 0) {
      this.emit('error', this.wireTerminalError)
    }
  }

  read(rowCount: number): Promise<T[]>
  read(rowCount: number, callback: CursorCallback<T>): void
  read(rowCount: number, callback?: CursorCallback<T>): Promise<T[]> | undefined {
    const promise = this.performRead(rowCount)
    if (callback !== undefined) {
      promise.then(
        (rows) => {
          const res = this.buildCompatResult(rows)
          callback(null, rows, res)
        },
        (err) => {
          const error = toError(err)
          callback(error, [], this.buildCompatResult([]))
        }
      )
      return
    }
    return promise
  }

  close(): Promise<void>
  close(callback: CursorCloseCallback): void
  close(callback?: CursorCloseCallback): Promise<void> | void {
    return toCallbackOrPromise(this.performClose(), callback)
  }

  end(): Promise<void>
  end(callback: CursorCloseCallback): void
  end(callback?: CursorCloseCallback): Promise<void> | void {
    if (callback !== undefined) {
      this.close(callback)
      return
    }
    return this.close()
  }

  async *[Symbol.asyncIterator](): AsyncIterableIterator<T> {
    const batchSize =
      this.config.batchSize !== undefined && this.config.batchSize > 0
        ? Math.floor(this.config.batchSize)
        : 100
    try {
      while (!this.closed || this.wireTerminalError !== undefined) {
        const rows = await this.read(batchSize)
        if (rows.length === 0) {
          break
        }
        for (let i = 0; i < rows.length; i++) {
          yield rows[i]!
        }
      }
    } finally {
      await this.close()
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  private async performRead(rowCount: number): Promise<T[]> {
    if (this.pendingAttach !== undefined) {
      await this.pendingAttach
    }
    if (this.activeOperation) {
      throw new Error('Cannot read from cursor while another read is in progress')
    }
    if (this.wireTerminalError !== undefined) {
      const err = this.wireTerminalError
      if (this.listenerCount('error') > 0) {
        this.emit('error', err)
      }
      throw err
    }
    if (this.closed) {
      return []
    }
    this.activeOperation = true
    try {
      if (this.nativeCursor !== undefined) {
        const rows = await this.nativeCursor.read(rowCount)
        if (this.nativeCursor.exhausted && !this.closed) {
          this.closed = true
          this.emit('end')
        }
        return rows
      }
      if (this.wireConn !== undefined) {
        return await this.readOverWireConn(rowCount)
      }
      throw new Error('Cursor must be submitted to a Client or Pool before reading')
    } catch (err) {
      if (this.listenerCount('error') > 0) {
        this.emit('error', toError(err))
      }
      throw err
    } finally {
      this.activeOperation = false
    }
  }

  private async performClose(): Promise<void> {
    if (this.pendingAttach !== undefined) {
      try {
        await this.pendingAttach
      } catch {
        this.closed = true
        return
      }
    }
    if (this.closed) {
      return
    }
    this.closed = true
    if (this.nativeCursor !== undefined) {
      await this.nativeCursor.close()
      this.emit('end')
      return
    }
    if (this.wireConn !== undefined && !this.wireClosed) {
      await new Promise<void>((resolve, reject) => {
        this.wirePendingClose = { resolve, reject }
        this.wireConn!.close({ type: 'P', name: '' })
        this.wireConn!.sync()
      })
    }
  }

  private readOverWireConn(rowCount: number): Promise<T[]> {
    if (this.wireTerminalError !== undefined) {
      return Promise.reject(this.wireTerminalError)
    }
    if (this.wireClosed || this.wireExhausted || rowCount === 0) {
      return Promise.resolve([])
    }
    if (this.wireReading) {
      return Promise.reject(new Error('Cannot read from cursor while another read is in progress'))
    }
    const conn = this.wireConn!
    const registry = buildCompatTypeRegistry(this.config.types)
    const preferredFormat: WireFormat = this.config.binary ? 1 : 0
    this.wireReading = true
    this.wirePendingRows = []

    return new Promise<T[]>((resolve, reject) => {
      this.wirePendingRead = { resolve, reject }
      if (!this.wireInitialized) {
        this.wireInitialized = true
        const paramOids = resolveParamOids(registry, this.values, preferredFormat)
        conn.parse({ text: this.text, types: paramOids })
        conn.bind({
          binary: this.config.binary,
          values: this.values,
        })
        conn.describe({ type: 'P' })
      }
      conn.execute({ rows: rowCount })
      conn.flush()
    })
  }

  private buildCompatResult(rows: T[]): Result<T> {
    const res = new Result<T>(this.config.rowMode === 'array')
    res.rows = rows
    res.rowCount = rows.length
    const fields = this.nativeCursor?.fields ?? this.wireFields
    res.fields = fields.map(toCompatField)
    return res
  }
}

export default Cursor
