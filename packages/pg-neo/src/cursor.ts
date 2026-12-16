import {
  type BackendMessage,
  type BorrowedDataRow,
  DatabaseError,
  type FieldDescription,
} from '@pg-neo/protocol'
import { resolveParamOids, type TypeRegistry, type WireFormat } from '@pg-neo/types'
import type {
  RawBatchConnection,
  RawBatchController,
  RawBatchHandler,
  RowMode,
} from './connection.js'
import { QueryAbortedError } from './errors.js'
import { PreparedStatementCache, type PreparedStatementEntry } from './prepared-cache.js'
import { RowDecoder } from './row-decoder.js'
import { encodeQueryParams, SQLSTATE } from './wire-helpers.js'

const DEFAULT_BATCH_SIZE = 100

/** Configuration options for a native `pg-neo` cursor. */
export interface CursorOptions {
  rowMode?: RowMode | undefined
  types?: TypeRegistry | undefined
  signal?: AbortSignal | undefined
  binaryMode?: boolean | undefined
  prepare?: boolean | undefined
  name?: string | undefined
  batchSize?: number | undefined
}

type CursorWirePhase = 'idle' | 'preparing' | 'reading' | 'suspended' | 'closing' | 'finished'

function isFatalDatabaseError(err: Error | undefined): boolean {
  return (
    err instanceof DatabaseError &&
    (err.severityNonLocalized === 'FATAL' || err.severity === 'FATAL')
  )
}

interface PendingOperation<R> {
  resolve: (value: R) => void
  reject: (reason: unknown) => void
}

/**
 * Protocol-level portal cursor using `Parse` -> `Bind` -> `Execute(maxRows)` + `Flush`
 * without `Sync` between batches, closing the portal cleanly with `Close('P')` + `Sync`.
 */
export class Cursor<T = Record<string, unknown>> implements AsyncIterable<T>, AsyncDisposable {
  private readonly conn: RawBatchConnection
  private readonly sql: string
  private readonly values: readonly unknown[]
  private readonly options: CursorOptions
  private readonly defaultBatchSize: number

  private ctrl: RawBatchController | undefined
  private phase: CursorWirePhase = 'idle'
  private _exhausted = false
  private _closed = false
  private _fields: readonly FieldDescription[] | undefined
  private rowDecoder: RowDecoder | undefined
  private resultFormats: readonly WireFormat[] = [0]
  private stmtName = ''
  private paramOids: readonly number[] = []
  private cacheKey: string | undefined
  private cachedHit = false
  private pendingEvictedStatementName: string | undefined

  private currentRows: T[] = []
  private pendingReadCount = 0
  private pendingRead: PendingOperation<T[]> | undefined
  private pendingClose: PendingOperation<void> | undefined
  private pendingError: Error | undefined
  private abortCleanup: (() => void) | undefined

  constructor(
    conn: RawBatchConnection,
    sql: string,
    values: readonly unknown[] = [],
    options: CursorOptions = {}
  ) {
    this.conn = conn
    this.sql = sql
    this.values = values
    this.options = options
    this.defaultBatchSize =
      options.batchSize !== undefined && options.batchSize > 0
        ? Math.floor(options.batchSize)
        : DEFAULT_BATCH_SIZE
  }

  /** Column metadata discovered from `RowDescription`, available after the first read begins. */
  get fields(): readonly FieldDescription[] | undefined {
    return this._fields
  }

  /** True once the server has reported all rows (`CommandComplete` / `EmptyQueryResponse`). */
  get exhausted(): boolean {
    return this._exhausted
  }

  /** True once `close()` has been called or the cursor has finished and closed its portal. */
  get closed(): boolean {
    return this._closed
  }

  /** Reads up to `maxRows` rows from the server portal (defaults to `options.batchSize` or 100). */
  read(maxRows = this.defaultBatchSize): Promise<T[]> {
    if (!Number.isInteger(maxRows) || maxRows < 0) {
      return Promise.reject(
        new RangeError(`cursor.read(maxRows) requires a non-negative integer, got ${maxRows}`)
      )
    }

    if (this.pendingRead !== undefined || this.pendingClose !== undefined) {
      return Promise.reject(
        new Error('Cannot call cursor.read() while another operation is in progress')
      )
    }

    if (this.pendingError !== undefined) {
      return Promise.reject(this.pendingError)
    }

    if (this.options.signal?.aborted) {
      if (this.ctrl === undefined) {
        this._closed = true
        this.phase = 'finished'
      }
      const abortErr = new QueryAbortedError(
        'QUERY_ABORTED',
        'Cursor operation aborted by AbortSignal',
        this.ctrl === undefined ? 'not-sent' : 'unknown'
      )
      this.pendingError = abortErr
      return Promise.reject(abortErr)
    }

    if (this._closed || this._exhausted || maxRows === 0) {
      return Promise.resolve([])
    }

    return new Promise<T[]>((resolve, reject) => {
      this.pendingRead = { resolve, reject }
      this.pendingReadCount = maxRows
      this.currentRows = []

      if (this.ctrl === undefined) {
        this.startBatch()
        return
      }

      if (this.phase !== 'suspended') {
        this.pendingRead = undefined
        reject(new Error(`Cursor cannot read in phase '${this.phase}'`))
        return
      }

      this.phase = 'reading'
      const bytes = this.ctrl.encoder.begin().execute('', maxRows).flushMessage().flush()
      this.ctrl.send(bytes)
    })
  }

  /** Closes the underlying server portal and releases the connection queue slot. */
  close(): Promise<void> {
    if (this.pendingClose !== undefined) {
      return new Promise<void>((resolve, reject) => {
        const prev = this.pendingClose!
        this.pendingClose = {
          resolve: () => {
            prev.resolve()
            resolve()
          },
          reject: (err) => {
            prev.reject(err)
            reject(err)
          },
        }
      })
    }

    if (this._closed || this.phase === 'finished' || isFatalDatabaseError(this.pendingError)) {
      this._closed = true
      return Promise.resolve()
    }

    if (this.ctrl === undefined && this.pendingRead === undefined) {
      this._closed = true
      this.phase = 'finished'
      return Promise.resolve()
    }

    return new Promise<void>((resolve, reject) => {
      this.pendingClose = { resolve, reject }
      if (this.ctrl !== undefined && this.phase === 'suspended') {
        this.sendCloseAndSync(this.ctrl)
      }
    })
  }

  async *[Symbol.asyncIterator](): AsyncIterableIterator<T> {
    try {
      while ((!this._closed && !this._exhausted) || this.pendingError !== undefined) {
        const batch = await this.read(this.defaultBatchSize)
        if (batch.length === 0) {
          break
        }
        for (let i = 0; i < batch.length; i++) {
          yield batch[i]!
        }
      }
    } finally {
      await this.close()
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  private getRegistry(ctrl: RawBatchController): TypeRegistry {
    return this.options.types ?? ctrl.typeRegistry
  }

  private useBinaryMode(ctrl: RawBatchController): boolean {
    return this.options.binaryMode ?? ctrl.binaryMode
  }

  private startBatch(): void {
    const signal = this.options.signal
    if (signal !== undefined) {
      const onAbort = () => {
        this.handleAbort()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.abortCleanup = () => {
        signal.removeEventListener('abort', onAbort)
      }
    }

    const handler: RawBatchHandler = {
      onStart: (ctrl) => this.handleStart(ctrl),
      onMessage: (msg, ctrl) => this.handleMessage(msg, ctrl),
      onDataRow: (row, ctrl) => this.handleDataRow(row, ctrl),
      onError: (err) => this.handleTransportError(err),
    }

    this.conn.enqueueRawBatch(handler)
  }

  private handleAbort(): void {
    const abortErr = new QueryAbortedError(
      'QUERY_ABORTED',
      'Cursor aborted by AbortSignal',
      this.ctrl === undefined ? 'not-sent' : 'unknown'
    )

    if (this.ctrl !== undefined) {
      if (this.phase === 'reading' || this.phase === 'preparing') {
        this.pendingError ??= abortErr
        void this.ctrl.cancel()
      } else if (this.phase === 'suspended') {
        this.pendingError ??= abortErr
        this.sendCloseAndSync(this.ctrl)
        return
      }
    } else {
      this.pendingError ??= abortErr
    }

    if (this.pendingRead !== undefined) {
      const pending = this.pendingRead
      this.pendingRead = undefined
      pending.reject(abortErr)
    }
  }

  private handleStart(ctrl: RawBatchController): void {
    this.ctrl = ctrl
    if (this._closed || this.options.signal?.aborted || this.pendingError !== undefined) {
      const abortErr =
        this.pendingError ??
        (this.options.signal?.aborted
          ? new QueryAbortedError('QUERY_ABORTED', 'Cursor aborted by AbortSignal', 'not-sent')
          : undefined)
      this.finishBatch(ctrl, abortErr)
      return
    }
    try {
      const registry = this.getRegistry(ctrl)
      const binaryMode = this.useBinaryMode(ctrl)
      const preferredFormat: WireFormat = binaryMode ? 1 : 0

      this.paramOids = resolveParamOids(registry, this.values, preferredFormat)

      const canPrepare = this.options.prepare !== false && ctrl.preparedCache.max > 0
      this.cacheKey = canPrepare
        ? PreparedStatementCache.makeKey(this.sql, this.paramOids, this.options.name)
        : undefined
      const cached = this.cacheKey !== undefined ? ctrl.preparedCache.get(this.cacheKey) : undefined

      if (cached !== undefined && !cached.pending) {
        this.cachedHit = true
        this.stmtName = cached.name
        this.paramOids = cached.paramTypes
        this.resultFormats = cached.fields.map((field) =>
          binaryMode && registry.hasBinaryCodec(field.dataTypeID) ? 1 : 0
        )
        this._fields = cached.fields.map((field, i) => ({
          ...field,
          format: this.resultFormats[i] ?? 0,
        }))
        this.phase = 'reading'
        this.sendBindExecuteFlush(ctrl, this.pendingReadCount)
        return
      }

      this.cachedHit = false
      this.stmtName =
        this.options.name ?? (canPrepare ? ctrl.preparedCache.nextStatementName() : '')

      this.phase = 'preparing'
      const bytes = ctrl.encoder
        .begin()
        .parse({
          name: this.stmtName,
          query: this.sql,
          types: this.paramOids,
        })
        .describe('S', this.stmtName)
        .flushMessage()
        .flush()
      ctrl.send(bytes)
    } catch (err) {
      this.finishBatch(ctrl, err instanceof Error ? err : new Error(String(err)))
    }
  }

  private sendBindExecuteFlush(ctrl: RawBatchController, maxRows: number): void {
    const { paramFormats, paramValues } = encodeQueryParams(
      this.getRegistry(ctrl),
      this.values,
      this.paramOids,
      this.paramOids,
      this.useBinaryMode(ctrl)
    )

    const enc = ctrl.encoder.begin()
    if (this.pendingEvictedStatementName !== undefined) {
      enc.close('S', this.pendingEvictedStatementName)
      this.pendingEvictedStatementName = undefined
    }
    const bytes = enc
      .bind({
        portal: '',
        statement: this.stmtName,
        paramFormats,
        values: paramValues,
        resultFormats: this.resultFormats,
      })
      .execute('', maxRows)
      .flushMessage()
      .flush()
    ctrl.send(bytes)
  }

  private sendCloseAndSync(ctrl: RawBatchController): void {
    if (this.phase === 'closing' || this.phase === 'finished') {
      return
    }
    this.phase = 'closing'
    const bytes = ctrl.encoder.begin().close('P', '').sync().flush()
    ctrl.send(bytes)
  }

  private settlePendingWaiters(error?: Error): void {
    if (this.pendingRead !== undefined) {
      const pending = this.pendingRead
      this.pendingRead = undefined
      if (error !== undefined) {
        pending.reject(error)
      } else {
        const rows = this.currentRows
        this.currentRows = []
        pending.resolve(rows)
      }
    }
    if (this.pendingClose !== undefined) {
      const pending = this.pendingClose
      this.pendingClose = undefined
      pending.resolve()
    }
  }

  private finishBatch(ctrl: RawBatchController, error?: Error): void {
    if (this.phase === 'finished') {
      if (error !== undefined) {
        this.pendingError ??= error
      }
      return
    }
    this.phase = 'finished'
    this._closed = true
    this.cleanupAbort()
    ctrl.finish()

    if (error !== undefined) {
      this.pendingError ??= error
    }
    this.settlePendingWaiters(error)
  }

  private handleMessage(msg: BackendMessage, ctrl: RawBatchController): void {
    switch (msg.kind) {
      case 'ParseComplete':
      case 'BindComplete':
      case 'CloseComplete':
      case 'NoticeResponse':
        return

      case 'ParameterDescription':
        this.paramOids = msg.dataTypeIDs
        return

      case 'RowDescription':
        if (this.phase === 'preparing') {
          this.onDescribeComplete(ctrl, msg.fields)
        }
        return

      case 'NoData':
        if (this.phase === 'preparing') {
          this.onDescribeComplete(ctrl, [])
        }
        return

      case 'PortalSuspended': {
        this.phase = 'suspended'
        if (this.pendingClose !== undefined || this.pendingError !== undefined) {
          this.sendCloseAndSync(ctrl)
          return
        }
        if (this.pendingRead !== undefined) {
          const pending = this.pendingRead
          const rows = this.currentRows
          this.currentRows = []
          this.pendingRead = undefined
          pending.resolve(rows)
        }
        return
      }

      case 'CommandComplete':
      case 'EmptyQueryResponse':
        this._exhausted = true
        this.sendCloseAndSync(ctrl)
        return

      case 'ErrorResponse': {
        if (
          this.cachedHit &&
          this.cacheKey !== undefined &&
          (msg.error.code === SQLSTATE.INVALID_SQL_STATEMENT ||
            msg.error.code === SQLSTATE.CACHED_PLAN_CHANGED)
        ) {
          ctrl.preparedCache.delete(this.cacheKey)
        }
        this.pendingError ??= msg.error
        if (isFatalDatabaseError(msg.error)) {
          // Server will close the TCP connection without ReadyForQuery; leave raw batch active
          // so Connection waits for socket close rather than reusing a dying socket.
          this.phase = 'finished'
          this._closed = true
          this.cleanupAbort()
          this.settlePendingWaiters(this.pendingError)
          return
        }
        if (this.phase !== 'closing') {
          this.phase = 'closing'
          ctrl.send(ctrl.encoder.begin().sync().flush())
        }
        return
      }

      case 'ReadyForQuery':
        this.finishBatch(ctrl, this.pendingError)
        return
    }
  }

  private onDescribeComplete(ctrl: RawBatchController, fields: readonly FieldDescription[]): void {
    const registry = this.getRegistry(ctrl)
    const binaryMode = this.useBinaryMode(ctrl)
    this.resultFormats = fields.map((field) =>
      binaryMode && registry.hasBinaryCodec(field.dataTypeID) ? 1 : 0
    )
    const formattedFields = fields.map((field, i) => ({
      ...field,
      format: this.resultFormats[i] ?? 0,
    }))
    this._fields = formattedFields

    if (this.cacheKey !== undefined && this.stmtName !== '') {
      const baseFields = fields.map((field) => ({ ...field, format: 0 as const }))
      const entry: PreparedStatementEntry = {
        key: this.cacheKey,
        name: this.stmtName,
        sql: this.sql,
        paramTypes: this.paramOids,
        fields: baseFields,
        resultFormats: baseFields.map(() => 0 as const),
      }
      this.pendingEvictedStatementName = ctrl.preparedCache.set(entry)
    }

    if (this.pendingClose !== undefined || this.pendingError !== undefined) {
      this.sendCloseAndSync(ctrl)
      return
    }

    this.phase = 'reading'
    try {
      this.sendBindExecuteFlush(ctrl, this.pendingReadCount)
    } catch (err) {
      this.pendingError = err instanceof Error ? err : new Error(String(err))
      this.phase = 'closing'
      const enc = ctrl.encoder.begin()
      if (this.pendingEvictedStatementName !== undefined) {
        enc.close('S', this.pendingEvictedStatementName)
        this.pendingEvictedStatementName = undefined
      }
      ctrl.send(enc.sync().flush())
    }
  }

  private handleDataRow(row: BorrowedDataRow, ctrl: RawBatchController): void {
    const fields = this._fields
    if (fields === undefined || this.pendingError !== undefined) {
      return
    }
    try {
      if (this.rowDecoder?.fields !== fields) {
        this.rowDecoder = new RowDecoder({
          fields,
          registry: this.getRegistry(ctrl),
          rowMode: this.options.rowMode ?? 'object',
          resultFormats: this.resultFormats,
          clampToFields: true,
        })
      }
      this.currentRows.push(this.rowDecoder.decode(row) as T)
    } catch (err) {
      this.pendingError ??= err instanceof Error ? err : new Error(String(err))
    }
  }

  private handleTransportError(error: Error): void {
    this.phase = 'finished'
    this._closed = true
    this.cleanupAbort()

    const err = this.pendingError ?? error
    this.pendingError = err
    this.settlePendingWaiters(err)
  }

  private cleanupAbort(): void {
    if (this.abortCleanup !== undefined) {
      this.abortCleanup()
      this.abortCleanup = undefined
    }
  }
}
