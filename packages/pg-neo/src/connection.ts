import type { Duplex } from 'node:stream'
import {
  type BackendMessage,
  BorrowedDataRow,
  DatabaseError,
  type FieldDescription,
  FrameReader,
  MessageEncoder,
  type NoticeMessageFields,
  PROTOCOL_VERSION_3_0,
  PROTOCOL_VERSION_3_2,
  type TransactionStatus,
} from '@pg-neo/protocol'
import { resolveParamOids, type TypeRegistry, type WireFormat } from '@pg-neo/types'
import {
  type ConnectionConfig,
  type ResolvedConnectionConfig,
  type ResolvedHostEndpoint,
  resolveConnectionConfig,
} from './config.js'
import { Cursor, type CursorOptions } from './cursor.js'
import { BudgetExceededError, ConnectionError, ProtocolError, QueryAbortedError } from './errors.js'
import {
  type BatchMessageHost,
  batchHasConflictingName,
  computeInitialParamOidsFromStep,
  createInternalStep,
  enforceRowBudgets,
  failStepInBatch,
  handleBatchMessage,
  type InternalStep,
  isCopyStatement,
  type QueuedBatch,
  type StepRequest,
  settleBatchFailure,
  stringToStepRequest,
  toStepRequest,
} from './pipeline-queue.js'
import { PreparedStatementCache, type PreparedStatementEntry } from './prepared-cache.js'
import { RowDecoder } from './row-decoder.js'
import { checkTargetSessionAttrs } from './session-attrs.js'
import {
  findUnsupportedClientEncodingInSql,
  hasMultipleStatements,
  isSupportedClientEncoding,
} from './sql-encoding-guard.js'
import { type StartupAuthHost, StartupAuthSession } from './startup-auth.js'
import { QueryStream, type QueryStreamOptions } from './stream.js'
import { dialEndpoint, sendCancelRequest, type Transport } from './transport.js'
import { attachCallerStack, encodeQueryParams, SQLSTATE } from './wire-helpers.js'

const EMPTY_PARAM_VALUES: readonly unknown[] = []
const CORK_FLUSH_BYTES = 1024

export type ConnectionState =
  | 'new'
  | 'connecting'
  | 'authenticating'
  | 'ready'
  | 'busy'
  | 'closing'
  | 'closed'
  | 'broken'

export type RowMode = 'object' | 'array'

/** Per-query request descriptor. */
export interface QueryRequest<T = Record<string, unknown>> {
  text?: string | undefined
  values?: ReadonlyArray<unknown> | undefined
  name?: string | undefined
  types?: ReadonlyArray<number> | undefined
  typeRegistry?: TypeRegistry | undefined
  binary?: boolean | undefined
  prepare?: boolean | undefined
  rowMode?: RowMode | undefined
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
  maxRows?: number | undefined
  maxResultBytes?: number | undefined
  onRow?: ((row: T) => void) | undefined
  onSimpleResult?: ((result: QueryResult<T>) => void) | undefined
}

/** Materialized result returned by `Connection.query()` and `Connection.pipeline()`. */
export interface QueryResult<T = Record<string, unknown>> {
  command: string
  rowCount: number | null
  oid?: number | null | undefined
  fields: ReadonlyArray<FieldDescription>
  rows: T[]
}

/** @internal Controller provided to active raw batch handlers (Cursor, Stream, SubmittableAdapter). */
export interface RawBatchController {
  readonly encoder: MessageEncoder
  readonly typeRegistry: TypeRegistry
  readonly binaryMode: boolean
  readonly preparedCache: PreparedStatementCache
  readonly socket: Duplex | undefined
  send(bytes: Buffer): boolean
  finish(): void
  cancel(): Promise<void>
}

/** @internal Low-level batch handler running inside `Connection` without EventEmitter overhead. */
export interface RawBatchHandler {
  onStart(ctrl: RawBatchController): void
  onMessage(msg: BackendMessage, ctrl: RawBatchController): void
  onDataRow(row: BorrowedDataRow, ctrl: RawBatchController): void
  onDrain?(ctrl: RawBatchController): void
  onError(error: Error): void
}

/** Minimal connection contract required by `Cursor` and `QueryStream`. */
export interface RawBatchConnection {
  enqueueRawBatch(handler: RawBatchHandler, signal?: AbortSignal): void
}

/** Optional lifecycle hooks invoked outside hot-path allocations. */
export interface ConnectionHooks {
  onNotice?: ((notice: NoticeMessageFields) => void) | undefined
  onNotification?:
    | ((notification: { processId: number; channel: string; payload: string }) => void)
    | undefined
  onParameterStatus?: ((name: string, value: string) => void) | undefined
  onError?: ((error: Error) => void) | undefined
  onEnd?: (() => void) | undefined
}

/** Options for coalesced `Connection.pipeline()` execution. */
export interface PipelineOptions {
  continueOnError?: boolean | undefined
  signal?: AbortSignal | undefined
}

/**
 * Single physical PostgreSQL connection state machine.
 * Uses direct socket callbacks + `FrameReader` + `MessageEncoder` with zero hot-path EventEmitter overhead.
 */
export class Connection implements AsyncDisposable {
  readonly config: ResolvedConnectionConfig
  readonly hooks: ConnectionHooks

  private _state: ConnectionState = 'new'
  private _txStatus: TransactionStatus = 'I'
  private _processId: number | undefined
  private _secretKey: Uint8Array | undefined
  private _activeEndpoint: ResolvedHostEndpoint | undefined
  private _negotiatedMinorVersion = 0
  private readonly _parameters = new Map<string, string>()

  private transport: Transport | undefined
  private readonly reader: FrameReader
  private readonly encoder: MessageEncoder
  private readonly preparedCache: PreparedStatementCache
  private readonly namedStatements = new Map<string, string>()
  private unsupportedClientEncoding: string | undefined
  private autoPrepareDisabledForSession: boolean
  private readonly pendingCloseStatements: string[] = []

  private readonly queue: QueuedBatch[] = []
  private readonly inflight: QueuedBatch[] = []
  private activeBatch: QueuedBatch | undefined
  private readonly rowDecoders = new WeakMap<readonly FieldDescription[], RowDecoder>()
  private readonly readyWaiters: Array<(ready: boolean) => void> = []
  private pendingCancels = 0
  private needsCancelSyncBarrier = false
  private writeBlocked = false
  private writeCorked = false
  private readonly flushCork = (): void => {
    if (!this.writeCorked) return
    this.writeCorked = false
    this.transport?.socket.uncork?.()
  }
  private readonly authSession = new StartupAuthSession()
  private readonly startupAuthHost: StartupAuthHost
  private readonly batchMessageHost: BatchMessageHost
  private connectDone:
    | {
        resolve: () => void
        reject: (err: Error) => void
      }
    | undefined

  // Bound socket handlers kept for clean detach
  private readonly handleSocketData = (chunk: Buffer) => this.onData(chunk)
  private readonly handleSocketError = (err: Error) => this.onTransportError(err)
  private readonly handleSocketClose = () => this.onTransportClose()
  private readonly handleSocketDrain = () => this.onDrain()

  constructor(config: string | ConnectionConfig = {}, hooks: ConnectionHooks = {}) {
    this.config = resolveConnectionConfig(config)
    this.hooks = hooks
    this.autoPrepareDisabledForSession = !this.config.prepareEnabled
    this.preparedCache = new PreparedStatementCache(this.config.prepareMax)
    this.encoder = new MessageEncoder()
    this.reader = new FrameReader({
      maxMessageSize: this.config.maxMessageSize,
      onMessage: (msg) => this.onBackendMessage(msg),
      onDataRowRaw: (buf, payloadOffset, payloadByteLength, fieldCount) =>
        this.onRawDataRow(buf, payloadOffset, payloadByteLength, fieldCount),
    })
    this.batchMessageHost = {
      recordNamedStatement: (name, text) => {
        this.namedStatements.set(name, text)
      },
      writePacket: (packet) => this.writePacket(packet),
      maybeSavePreparedEntry: (step) => this.maybeSavePreparedEntry(step),
      handleCacheError: (step) => this.handleCacheError(step),
      clearPendingSteps: (steps, startIndex) => this.clearPendingSteps(steps, startIndex),
      setTxStatus: (status) => {
        this._txStatus = status
      },
      completeReadyForQuery: (batch) => {
        if (batch.cancelSent && !batch.sawCancelError) {
          this.needsCancelSyncBarrier = true
        }
        // Transition state before resolving caller promises
        this.activeBatch = undefined
        this.pumpQueue()
      },
    }
    this.startupAuthHost = {
      config: this.config,
      encoder: this.encoder,
      getPeerCertificateDer: () => this.transport?.getPeerCertificateDer(),
      writePacket: (packet) => this.writePacket(packet),
      failStartup: (err) => this.failStartup(err),
      completeStartup: (txStatus) => {
        this._txStatus = txStatus
        this.activeBatch = undefined
        this._state = 'ready'
        const done = this.connectDone
        this.connectDone = undefined
        done?.resolve()
      },
    }
  }

  /** Connects to the configured endpoint(s), authenticates, and validates `target_session_attrs`. */
  static async connect(
    config: string | ConnectionConfig = {},
    hooks: ConnectionHooks = {},
    signal?: AbortSignal
  ): Promise<Connection> {
    const conn = new Connection(config, hooks)
    await conn.connect(signal)
    return conn
  }

  get state(): ConnectionState {
    return this._state
  }

  get txStatus(): TransactionStatus {
    return this._txStatus
  }

  get processId(): number | undefined {
    return this._processId
  }

  get secretKey(): Uint8Array | undefined {
    return this._secretKey
  }

  get activeEndpoint(): ResolvedHostEndpoint | undefined {
    return this._activeEndpoint
  }

  get negotiatedMinorVersion(): number {
    return this._negotiatedMinorVersion
  }

  get parameters(): ReadonlyMap<string, string> {
    return this._parameters
  }

  get preparedStatementCount(): number {
    return this.preparedCache.size
  }

  get isAutoPrepareDisabled(): boolean {
    return this.autoPrepareDisabledForSession
  }

  /** Connects to endpoints in order, honoring `target_session_attrs`. */
  async connect(signal?: AbortSignal): Promise<void> {
    if (this._state !== 'new') {
      throw new ConnectionError(
        'CONNECTION_FAILED',
        `Cannot connect when Connection state is '${this._state}'`,
        { outcome: 'not-sent' }
      )
    }

    const tsa = this.config.target_session_attrs
    const errors: Error[] = []

    const tryPass = async (allowStandbyFallback: boolean): Promise<boolean> => {
      for (const endpoint of this.config.endpoints) {
        if (signal?.aborted) {
          this._state = 'closed'
          throw new QueryAbortedError('QUERY_ABORTED', 'Connection aborted', 'not-sent')
        }

        const deadline =
          this.config.connectTimeoutMs > 0 ? Date.now() + this.config.connectTimeoutMs : undefined

        try {
          await this.connectSingleEndpoint(endpoint, signal, deadline)
          const ok = await checkTargetSessionAttrs({
            tsa,
            allowStandbyFallback,
            endpoint,
            connectTimeoutMs: this.config.connectTimeoutMs,
            parameters: this._parameters,
            signal,
            deadline,
            query: (req) => this.query(req),
          })
          if (ok) {
            return true
          }
          const mismatch = new ConnectionError(
            'SESSION_ATTRS_MISMATCH',
            `Endpoint ${endpoint.host}:${endpoint.port} did not satisfy target_session_attrs=${tsa}`,
            {
              outcome: 'not-sent',
              host: endpoint.host,
              port: endpoint.port,
            }
          )
          errors.push(mismatch)
          await this.resetTransportForNextHost()
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err))
          errors.push(error)
          await this.resetTransportForNextHost()
        }
      }
      return false
    }

    let connected = await tryPass(false)
    if (!connected && tsa === 'prefer-standby' && !signal?.aborted) {
      connected = await tryPass(true)
    }

    if (!connected) {
      this._state = 'closed'
      if (errors.length === 1) {
        throw errors[0]!
      }
      throw new ConnectionError(
        'ALL_HOSTS_FAILED',
        `Failed to connect to any configured host (${this.config.endpoints.map((e) => `${e.host}:${e.port}`).join(', ')})`,
        {
          outcome: 'not-sent',
          errors,
        }
      )
    }
  }

  /** Executes a single SQL query (Simple Query, auto-prepared Extended Query, or binary mode). */
  async query<T = Record<string, unknown>>(
    textOrRequest: string | QueryRequest<T>,
    values?: ReadonlyArray<unknown>
  ): Promise<QueryResult<T>> {
    const stepRequest =
      typeof textOrRequest === 'string'
        ? stringToStepRequest(textOrRequest, values)
        : toStepRequest(textOrRequest)

    try {
      return await this.executeSingleWithRetry<T>(stepRequest, 0)
    } catch (err) {
      attachCallerStack(err)
      throw err
    }
  }

  /** Sends multiple queries coalesced into a single TCP write batch. */
  async pipeline(
    requests: ReadonlyArray<string | QueryRequest>,
    options?: { continueOnError?: false; signal?: AbortSignal | undefined }
  ): Promise<Array<QueryResult>>
  async pipeline(
    requests: ReadonlyArray<string | QueryRequest>,
    options: { continueOnError: true; signal?: AbortSignal | undefined }
  ): Promise<Array<QueryResult & { error?: Error | undefined }>>
  async pipeline(
    requests: ReadonlyArray<string | QueryRequest>,
    options: PipelineOptions = {}
  ): Promise<Array<QueryResult & { error?: Error | undefined }>> {
    try {
      if (options.signal?.aborted) {
        throw new QueryAbortedError('QUERY_ABORTED', 'Pipeline aborted before sending', 'not-sent')
      }

      const normalized: StepRequest[] = requests.map((r) =>
        typeof r === 'string' ? stringToStepRequest(r) : toStepRequest(r)
      )
      if (normalized.length === 0) {
        this.assertUsableForQuery()
        return []
      }

      for (const req of normalized) {
        this.assertUsableForQuery()
        if (req.hasExplicitText) {
          const badEnc = findUnsupportedClientEncodingInSql(req.text, req.values)
          if (badEnc !== undefined) {
            throw new ProtocolError(
              'UNSUPPORTED_ENCODING',
              `Unsupported client_encoding "${badEnc}": pg-neo only supports UTF8`
            )
          }
        }
        this.validateNamedRequest(req.name, req.hasExplicitText ? req.text : undefined)
      }

      const pendingDepth = this.inflight.length + this.queue.length + normalized.length
      if (pendingDepth > this.config.maxQueueDepth) {
        throw new BudgetExceededError(
          'MAX_QUEUE_DEPTH_EXCEEDED',
          `Queued operations (${pendingDepth}) exceed maxQueueDepth (${this.config.maxQueueDepth})`,
          this.config.maxQueueDepth,
          pendingDepth
        )
      }

      // Ensure any uncached binary statements are prepared before coalescing the pipeline
      const useBinaryDefault = this.config.binaryMode
      for (const req of normalized) {
        const wantBinary = req.binary ?? useBinaryDefault
        const allowPrepare =
          (req.prepare ?? !this.autoPrepareDisabledForSession) && !hasMultipleStatements(req.text)
        if (wantBinary && allowPrepare && !this.hasPreparedEntry(req, 1)) {
          await this.ensurePrepared(req)
          if (options.signal?.aborted) {
            throw new QueryAbortedError(
              'QUERY_ABORTED',
              'Pipeline aborted before sending',
              'not-sent'
            )
          }
          this.assertUsableForQuery()
        }
      }

      const continueOnError = options.continueOnError ?? false
      const promises: Array<Promise<QueryResult>> = []
      const steps: InternalStep[] = []
      const createdPending: Array<{ key: string; name: string }> = []
      const enc = this.encoder.begin()

      try {
        this.emitPendingCloses(enc)
        for (const req of normalized) {
          const step = this.encodeQueryIntoEncoder(enc, req, true)
          if (step.saveToCache && step.cacheKey !== undefined && step.statementName) {
            createdPending.push({ key: step.cacheKey, name: step.statementName })
          }
          steps.push(step)
          promises.push(
            new Promise<QueryResult>((resolve, reject) => {
              step.resolve = (res) => resolve(res as QueryResult)
              step.reject = reject
            })
          )
          if (continueOnError) {
            enc.sync()
          }
        }

        if (!continueOnError) {
          enc.sync()
        }
      } catch (err) {
        enc.reset()
        this.rollbackPendingEntries(createdPending)
        throw err
      }

      const payload = enc.flush()
      this.pendingCloseStatements.length = 0
      const batch: QueuedBatch = {
        kind: 'pipeline',
        steps,
        currentStepIndex: 0,
        expectedReadyCount: continueOnError ? steps.length : 1,
        readyCount: 0,
        continueOnError,
        payload,
      }

      if (options.signal) {
        const onAbort = () => this.abortBatch(batch, 'QUERY_ABORTED')
        options.signal.addEventListener('abort', onAbort, { once: true })
        batch.cleanupAbort = () => options.signal?.removeEventListener('abort', onAbort)
      }

      this.enqueueBatch(batch)
      if (!continueOnError) {
        return await Promise.all(promises)
      }
      const settled = await Promise.allSettled(promises)
      return settled.map((s) =>
        s.status === 'fulfilled'
          ? s.value
          : {
              command: '',
              rowCount: null,
              fields: [],
              rows: [],
              error: s.reason instanceof Error ? s.reason : new Error(String(s.reason)),
            }
      )
    } catch (err) {
      attachCallerStack(err)
      throw err
    }
  }

  /** Opens a paginated forward-only protocol cursor on this connection. */
  cursor<T = Record<string, unknown>>(
    text: string,
    values?: ReadonlyArray<unknown>,
    options?: CursorOptions
  ): Cursor<T>
  cursor<T = Record<string, unknown>>(
    request: CursorOptions & { text: string; values?: ReadonlyArray<unknown> | undefined }
  ): Cursor<T>
  cursor<T = Record<string, unknown>>(
    textOrRequest:
      | string
      | (CursorOptions & { text: string; values?: ReadonlyArray<unknown> | undefined }),
    values?: ReadonlyArray<unknown>,
    options?: CursorOptions
  ): Cursor<T> {
    if (typeof textOrRequest === 'string') {
      return new Cursor<T>(this, textOrRequest, values, options)
    }
    const { text, values: reqValues, ...rest } = textOrRequest
    return new Cursor<T>(this, text, reqValues, rest)
  }

  /** Opens an objectMode Readable stream backed by a protocol cursor on this connection. */
  stream<T = Record<string, unknown>>(
    text: string,
    values?: ReadonlyArray<unknown>,
    options?: QueryStreamOptions
  ): QueryStream<T>
  stream<T = Record<string, unknown>>(
    request: QueryStreamOptions & { text: string; values?: ReadonlyArray<unknown> | undefined }
  ): QueryStream<T>
  stream<T = Record<string, unknown>>(
    textOrRequest:
      | string
      | (QueryStreamOptions & { text: string; values?: ReadonlyArray<unknown> | undefined }),
    values?: ReadonlyArray<unknown>,
    options?: QueryStreamOptions
  ): QueryStream<T> {
    if (typeof textOrRequest === 'string') {
      return new QueryStream<T>(this, textOrRequest, values, options)
    }
    const { text, values: reqValues, ...rest } = textOrRequest
    return new QueryStream<T>(this, text, reqValues, rest)
  }

  /** Re-references the underlying socket on the Node.js event loop. */
  ref(): void {
    this.transport?.ref()
  }

  /** Allows the Node.js process to exit while this connection is idle. */
  unref(): void {
    this.transport?.unref()
  }

  /** Sends an out-of-band PostgreSQL CancelRequest for the currently running query. */
  async cancel(): Promise<void> {
    await this.dispatchCancel()
  }

  private async dispatchCancel(): Promise<void> {
    if (this.inflight.length > 0) {
      throw new ConnectionError(
        'CONNECTION_FAILED',
        'Cannot cancel while pipelined queries are in flight on this connection',
        { outcome: 'not-sent' }
      )
    }
    if (
      this._activeEndpoint === undefined ||
      this._processId === undefined ||
      this._secretKey === undefined
    ) {
      return
    }
    if (this.activeBatch !== undefined) {
      this.activeBatch.cancelSent = true
    } else {
      this.needsCancelSyncBarrier = true
    }
    this.pendingCancels++
    try {
      await sendCancelRequest(
        this._activeEndpoint,
        this._processId,
        this._secretKey,
        this.config,
        this.transport?.encrypted ?? false
      )
    } finally {
      this.pendingCancels--
      this.pumpQueue()
    }
  }

  /** @internal Exposes the underlying transport stream for cold-path compatibility adapters. */
  getSocket(): Duplex | undefined {
    return this.transport?.socket
  }

  /** @internal Enqueues a low-level raw batch handler (used by Cursor, QueryStream, SubmittableAdapter). */
  enqueueRawBatch(handler: RawBatchHandler, signal?: AbortSignal): void {
    if (signal?.aborted) {
      handler.onError(
        new QueryAbortedError('QUERY_ABORTED', 'Operation aborted before sending', 'not-sent')
      )
      return
    }

    if (this._state === 'closing' || this._state === 'closed' || this._state === 'broken') {
      handler.onError(
        new ConnectionError(
          'CONNECTION_CLOSED',
          `Cannot execute query on connection in state '${this._state}'`,
          { outcome: 'not-sent' }
        )
      )
      return
    }

    if (this._state !== 'ready' && this._state !== 'busy') {
      handler.onError(
        new ConnectionError(
          'CONNECTION_FAILED',
          `Connection is not ready (current state: '${this._state}')`,
          { outcome: 'not-sent' }
        )
      )
      return
    }

    const pendingDepth = this.inflight.length + this.queue.length
    if (pendingDepth >= this.config.maxQueueDepth) {
      handler.onError(
        new BudgetExceededError(
          'MAX_QUEUE_DEPTH_EXCEEDED',
          `Queued operations (${pendingDepth}) exceed maxQueueDepth (${this.config.maxQueueDepth})`,
          this.config.maxQueueDepth,
          pendingDepth
        )
      )
      return
    }

    const batch: QueuedBatch = {
      kind: 'raw',
      steps: [],
      currentStepIndex: 0,
      expectedReadyCount: 0,
      readyCount: 0,
      continueOnError: false,
      rawHandler: handler,
    }

    const conn = this
    const ctrl: RawBatchController = {
      encoder: this.encoder,
      typeRegistry: this.config.typeRegistry,
      binaryMode: this.config.binaryMode,
      preparedCache: this.preparedCache,
      get socket() {
        return conn.transport?.socket
      },
      send(bytes: Buffer): boolean {
        if (conn.activeBatch !== batch || !conn.transport) {
          return false
        }
        const ok = conn.transport.socket.write(bytes)
        if (!ok) {
          conn.writeBlocked = true
        }
        return ok
      },
      finish() {
        conn.finishRawBatch(batch)
      },
      cancel() {
        return conn.cancel()
      },
    }

    batch.rawController = ctrl

    if (signal) {
      const onAbort = () => this.abortRawBatch(batch)
      signal.addEventListener('abort', onAbort, { once: true })
      batch.rawCleanupAbort = () => signal.removeEventListener('abort', onAbort)
    }

    this.enqueueBatch(batch)
  }

  /**
   * Resolves `true` once the connection returns to `'ready'` (e.g. after draining an in-flight
   * cancellation), or `false` if it closes, breaks, or does not become ready within `timeoutMs`.
   */
  waitForReady(timeoutMs = 5_000): Promise<boolean> {
    if (this._state === 'ready') {
      return Promise.resolve(true)
    }
    if (this._state !== 'busy') {
      return Promise.resolve(false)
    }

    return new Promise<boolean>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const onReady = (ready: boolean) => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        resolve(ready)
      }

      this.readyWaiters.push(onReady)

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return
          settled = true
          const idx = this.readyWaiters.indexOf(onReady)
          if (idx !== -1) {
            this.readyWaiters.splice(idx, 1)
          }
          resolve(false)
        }, timeoutMs)
        timer.unref?.()
      }
    })
  }

  private notifyReadyWaiters(ready: boolean): void {
    if (this.readyWaiters.length === 0) return
    const waiters = this.readyWaiters.splice(0, this.readyWaiters.length)
    for (let i = 0; i < waiters.length; i++) {
      waiters[i]!(ready)
    }
  }

  /** Gracefully terminates the session and destroys the socket. */
  async close(): Promise<void> {
    if (this._state === 'closed') return

    const prev = this._state
    this._state = 'closing'
    this.notifyReadyWaiters(false)

    if (this.transport && prev !== 'broken') {
      try {
        const pkt = this.encoder.begin().terminate().flush()
        await new Promise<void>((resolve) => {
          this.transport?.socket.write(pkt, () => resolve())
        })
      } catch {
        // Ignore write error while closing
      }
    }

    this.teardownTransport()
    this._state = 'closed'

    const closeErr = new ConnectionError('CONNECTION_CLOSED', 'Connection closed', {
      outcome: 'unknown',
    })
    this.failPendingOperations(closeErr)
    this.hooks.onEnd?.()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  private async connectSingleEndpoint(
    endpoint: ResolvedHostEndpoint,
    signal?: AbortSignal,
    deadline?: number
  ): Promise<void> {
    this.resetSessionStateForConnect()

    const transport = await dialEndpoint(endpoint, this.config, signal)
    this.transport = transport
    this._activeEndpoint = endpoint
    this.reader.reset()
    this.attachTransport(transport)

    this._state = 'authenticating'

    const startupPromise = new Promise<void>((resolve, reject) => {
      this.connectDone = { resolve, reject }
    })

    let startupTimer: ReturnType<typeof setTimeout> | undefined
    const onStartupAbort = () => {
      this.failStartup(new QueryAbortedError('QUERY_ABORTED', 'Connection aborted', 'not-sent'))
    }

    if (signal?.aborted) {
      onStartupAbort()
    } else {
      if (signal) {
        signal.addEventListener('abort', onStartupAbort, { once: true })
      }
      if (deadline !== undefined) {
        const remainingMs = deadline - Date.now()
        if (remainingMs <= 0) {
          this.failStartup(this.createConnectTimeoutError(endpoint))
        } else {
          startupTimer = setTimeout(() => {
            this.failStartup(this.createConnectTimeoutError(endpoint))
          }, remainingMs)
          startupTimer.unref?.()
        }
      }
    }

    if (this._state === 'authenticating') {
      const protoCode =
        this.config.protocolVersion === '3.2' ? PROTOCOL_VERSION_3_2 : PROTOCOL_VERSION_3_0

      const startupParams: Record<string, string | undefined> = {
        user: this.config.user,
        database: this.config.database,
        client_encoding: this.config.client_encoding,
        application_name: this.config.application_name,
        options: this.config.options,
        ...this.config.params,
      }
      if (this.config.statementTimeoutMs !== undefined) {
        startupParams.statement_timeout = String(this.config.statementTimeoutMs)
      }
      if (this.config.idleInTransactionSessionTimeoutMs !== undefined) {
        startupParams.idle_in_transaction_session_timeout = String(
          this.config.idleInTransactionSessionTimeoutMs
        )
      }

      const startupPacket = this.encoder.begin().startup(startupParams, protoCode).flush()

      const startupBatch: QueuedBatch = {
        kind: 'startup',
        steps: [],
        currentStepIndex: 0,
        expectedReadyCount: 1,
        readyCount: 0,
        continueOnError: false,
      }
      this.activeBatch = startupBatch
      this.writePacket(startupPacket)
    }

    try {
      await startupPromise
    } finally {
      if (startupTimer !== undefined) clearTimeout(startupTimer)
      signal?.removeEventListener('abort', onStartupAbort)
    }
  }

  private createConnectTimeoutError(
    endpoint: ResolvedHostEndpoint,
    cause?: unknown
  ): ConnectionError {
    return new ConnectionError(
      'CONNECTION_TIMEOUT',
      `Connection timeout after ${this.config.connectTimeoutMs}ms to ${endpoint.host}:${endpoint.port}`,
      {
        outcome: 'not-sent',
        host: endpoint.host,
        port: endpoint.port,
        ...(cause !== undefined ? { cause } : {}),
      }
    )
  }

  private resetSessionStateForConnect(): void {
    this._state = 'connecting'
    this._parameters.clear()
    this._processId = undefined
    this._secretKey = undefined
    this._txStatus = 'I'
    this._negotiatedMinorVersion = this.config.protocolVersion === '3.2' ? 2 : 0
    this.pendingCancels = 0
    this.needsCancelSyncBarrier = false
    this.unsupportedClientEncoding = undefined
    this.preparedCache.clear()
    this.namedStatements.clear()
    this.pendingCloseStatements.length = 0
    this.authSession.reset()
    this.autoPrepareDisabledForSession = !this.config.prepareEnabled
  }

  private async resetTransportForNextHost(): Promise<void> {
    this.teardownTransport()
    this.activeBatch = undefined
    this.connectDone = undefined
    this.authSession.reset()
    this.pendingCloseStatements.length = 0
    this.inflight.length = 0
    this.queue.length = 0
    this.writeBlocked = false
    this.writeCorked = false
    this._state = 'connecting'
  }

  private assertUsableForQuery(): void {
    if (this._state === 'broken' && this.unsupportedClientEncoding !== undefined) {
      throw new ProtocolError(
        'UNSUPPORTED_ENCODING',
        `Unsupported client_encoding "${this.unsupportedClientEncoding}": pg-neo only supports UTF8`
      )
    }
    if (
      this._state === 'closed' ||
      this._state === 'closing' ||
      this._state === 'broken' ||
      this._state === 'new' ||
      !this.transport
    ) {
      throw new ConnectionError(
        'CONNECTION_CLOSED',
        `Cannot execute query on Connection in state '${this._state}'`,
        { outcome: 'not-sent' }
      )
    }
  }

  private validateNamedRequest(name?: string, text?: string): void {
    if (!name || text === undefined) {
      return
    }
    const prev = this.namedStatements.get(name)
    if (prev !== undefined && prev !== text) {
      throw new Error(
        `Prepared statements must be unique - '${name}' was used for a different statement`
      )
    }
    if (this.activeBatch && batchHasConflictingName(this.activeBatch, name, text)) {
      throw new Error(
        `Prepared statements must be unique - '${name}' was used for a different statement`
      )
    }
    for (let i = 0; i < this.inflight.length; i++) {
      if (batchHasConflictingName(this.inflight[i]!, name, text)) {
        throw new Error(
          `Prepared statements must be unique - '${name}' was used for a different statement`
        )
      }
    }
    for (let i = 0; i < this.queue.length; i++) {
      if (batchHasConflictingName(this.queue[i]!, name, text)) {
        throw new Error(
          `Prepared statements must be unique - '${name}' was used for a different statement`
        )
      }
    }
  }

  private async executeSingleWithRetry<T>(
    stepRequest: StepRequest,
    attempt: number
  ): Promise<QueryResult<T>> {
    const stepRef: { step?: InternalStep } = {}
    try {
      return await this.executeSingle<T>(stepRequest, stepRef)
    } catch (err) {
      const step = stepRef.step
      if (
        attempt === 0 &&
        err instanceof DatabaseError &&
        step !== undefined &&
        step.settledTxStatus === 'I'
      ) {
        if (err.code === SQLSTATE.CACHED_PLAN_CHANGED) {
          this.invalidateMatchingCache(stepRequest)
          return this.executeSingleWithRetry(stepRequest, 1)
        }
        // PgBouncer transaction-pooling auto-prepared statement mismatch
        if (
          !stepRequest.name &&
          step.usedAutoPrepare === true &&
          (err.code === SQLSTATE.INVALID_SQL_STATEMENT ||
            err.code === SQLSTATE.DUPLICATE_PREPARED_STATEMENT)
        ) {
          this.autoPrepareDisabledForSession = true
          this.preparedCache.clear()
          return this.executeSingleWithRetry({ ...stepRequest, prepare: false }, 1)
        }
      }
      throw err
    }
  }

  private emitPendingCloses(enc: MessageEncoder): void {
    for (let i = 0; i < this.pendingCloseStatements.length; i++) {
      enc.close('S', this.pendingCloseStatements[i]!)
    }
  }

  private clearPendingEntry(key: string, name: string): boolean {
    const entry = this.preparedCache.get(key)
    if (entry?.pending && entry.name === name) {
      this.preparedCache.delete(key)
      return true
    }
    return false
  }

  private clearPendingSteps(steps: readonly InternalStep[], startIndex = 0): void {
    for (let i = startIndex; i < steps.length; i++) {
      const s = steps[i]!
      if (s.saveToCache && s.cacheKey !== undefined && s.statementName) {
        if (this.clearPendingEntry(s.cacheKey, s.statementName) && s.parseComplete) {
          this.pendingCloseStatements.push(s.statementName)
        }
      }
    }
  }

  private rollbackPendingEntries(created: ReadonlyArray<{ key: string; name: string }>): void {
    for (let i = 0; i < created.length; i++) {
      const { key, name } = created[i]!
      this.clearPendingEntry(key, name)
    }
  }

  private invalidateMatchingCache(stepRequest: StepRequest): void {
    const formatForParams: WireFormat = (stepRequest.binary ?? this.config.binaryMode) ? 1 : 0
    const paramOids = this.computeInitialParamOids(stepRequest, formatForParams)
    if (stepRequest.name && !stepRequest.hasExplicitText) {
      this.preparedCache.deleteByName(stepRequest.name)
      return
    }
    const key = PreparedStatementCache.makeKey(stepRequest.text, paramOids, stepRequest.name)
    this.preparedCache.delete(key)
  }

  private async executeSingle<T>(
    stepRequest: StepRequest,
    stepRef: { step?: InternalStep }
  ): Promise<QueryResult<T>> {
    if (stepRequest.signal?.aborted) {
      throw new QueryAbortedError('QUERY_ABORTED', 'Query aborted before sending', 'not-sent')
    }
    this.assertUsableForQuery()
    this.validateNamedRequest(
      stepRequest.name,
      stepRequest.hasExplicitText ? stepRequest.text : undefined
    )

    const pendingDepth = this.inflight.length + this.queue.length
    if (pendingDepth >= this.config.maxQueueDepth) {
      throw new BudgetExceededError(
        'MAX_QUEUE_DEPTH_EXCEEDED',
        `Queue depth (${pendingDepth}) reached maxQueueDepth (${this.config.maxQueueDepth})`,
        this.config.maxQueueDepth,
        pendingDepth + 1
      )
    }

    const wantBinary = stepRequest.binary ?? this.config.binaryMode
    const allowPrepare =
      (stepRequest.prepare ?? !this.autoPrepareDisabledForSession) &&
      !hasMultipleStatements(stepRequest.text)

    // Binary cache miss requires Describe('S') first to determine column OIDs & formats
    if (wantBinary && allowPrepare && !this.hasPreparedEntry(stepRequest, 1)) {
      await this.ensurePrepared(stepRequest, stepRef)
      if (stepRequest.signal?.aborted) {
        throw new QueryAbortedError('QUERY_ABORTED', 'Query aborted before sending', 'not-sent')
      }
      this.assertUsableForQuery()
    }

    const enc = this.encoder.begin()
    let step: InternalStep
    try {
      this.emitPendingCloses(enc)
      step = this.encodeQueryIntoEncoder(enc, stepRequest)
      if (step.mode !== 'simple') {
        enc.sync()
      }
    } catch (err) {
      enc.reset()
      throw err
    }
    const payload = enc.flush()
    this.pendingCloseStatements.length = 0
    stepRef.step = step

    const effectiveTimeout = stepRequest.timeoutMs ?? this.config.queryTimeoutMs
    const hasTimeout = effectiveTimeout !== undefined && effectiveTimeout > 0
    const batch: QueuedBatch = {
      kind: 'query',
      steps: [step],
      currentStepIndex: 0,
      expectedReadyCount: 1,
      readyCount: 0,
      continueOnError: false,
      payload,
      pipelinable:
        stepRequest.signal === undefined &&
        !hasTimeout &&
        step.mode === 'extended' &&
        !isCopyStatement(step.request.text),
    }

    const resultPromise = new Promise<QueryResult<T>>((resolve, reject) => {
      step.resolve = (res) => resolve(res as QueryResult<T>)
      step.reject = reject
    })

    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => this.abortBatch(batch, 'QUERY_ABORTED')

    if (stepRequest.signal) {
      stepRequest.signal.addEventListener('abort', onAbort, { once: true })
    }
    if (hasTimeout) {
      timer = setTimeout(
        () => this.abortBatch(batch, 'QUERY_TIMEOUT', effectiveTimeout),
        effectiveTimeout
      )
      timer.unref?.()
    }

    step.cleanupAbort = () => {
      if (timer !== undefined) clearTimeout(timer)
      stepRequest.signal?.removeEventListener('abort', onAbort)
    }

    this.enqueueBatch(batch)
    return resultPromise
  }

  private hasPreparedEntry(stepRequest: StepRequest, preferredFormat: WireFormat): boolean {
    if (stepRequest.name && !stepRequest.hasExplicitText) {
      return this.preparedCache.getByName(stepRequest.name) !== undefined
    }
    const paramOids = this.computeInitialParamOids(stepRequest, preferredFormat)
    const cacheKey = PreparedStatementCache.makeKey(stepRequest.text, paramOids, stepRequest.name)
    return this.preparedCache.get(cacheKey) !== undefined
  }

  private async ensurePrepared(
    stepRequest: StepRequest,
    stepRef?: { step?: InternalStep }
  ): Promise<void> {
    if (!stepRequest.hasExplicitText && stepRequest.name) {
      const existingByName = this.preparedCache.getByName(stepRequest.name)
      if (existingByName !== undefined) {
        return
      }
    }

    const paramOids = this.computeInitialParamOids(stepRequest, 1)
    const sqlText = stepRequest.text
    const cacheKey = PreparedStatementCache.makeKey(
      stepRequest.hasExplicitText
        ? sqlText
        : (this.namedStatements.get(stepRequest.name ?? '') ?? ''),
      paramOids,
      stepRequest.name
    )
    if (this.preparedCache.get(cacheKey) !== undefined) {
      return
    }

    const stmtName = stepRequest.name || this.preparedCache.nextStatementName()
    const enc = this.encoder.begin()
    this.emitPendingCloses(enc)
    const dummyEntry: PreparedStatementEntry = {
      key: cacheKey,
      name: stmtName,
      sql: sqlText,
      paramTypes: paramOids,
      fields: [],
      resultFormats: [1],
      pending: true,
    }
    const evicted = this.preparedCache.set(dummyEntry)
    if (evicted !== undefined) {
      enc.close('S', evicted)
    }
    if (stepRequest.hasExplicitText || !stepRequest.name) {
      enc.parse({ name: stmtName, query: sqlText, types: paramOids })
    }
    enc.describe('S', stmtName)
    enc.sync()
    const payload = enc.flush()
    this.pendingCloseStatements.length = 0

    const step = createInternalStep(
      stepRequest,
      'describe',
      cacheKey,
      stmtName,
      true,
      paramOids,
      [],
      !stepRequest.name && stepRequest.hasExplicitText
    )
    if (stepRef) {
      stepRef.step = step
    }

    const promise = new Promise<void>((resolve, reject) => {
      step.resolve = () => resolve()
      step.reject = reject
    })

    const batch: QueuedBatch = {
      kind: 'query',
      steps: [step],
      currentStepIndex: 0,
      expectedReadyCount: 1,
      readyCount: 0,
      continueOnError: false,
      payload,
    }

    this.enqueueBatch(batch)
    await promise
  }

  private computeInitialParamOids(
    stepRequest: StepRequest,
    preferredFormat: WireFormat
  ): readonly number[] {
    return computeInitialParamOidsFromStep(
      stepRequest,
      this.config.typeRegistry,
      preferredFormat,
      resolveParamOids
    )
  }

  private encodeQueryIntoEncoder(
    enc: MessageEncoder,
    stepRequest: StepRequest,
    forceExtended = false
  ): InternalStep {
    const sqlText = stepRequest.text
    const values = stepRequest.values
    const hasValues = values !== undefined && values.length > 0
    const wantBinary = stepRequest.binary ?? this.config.binaryMode
    const preferPrepared =
      (stepRequest.prepare ?? !this.autoPrepareDisabledForSession) &&
      !hasMultipleStatements(sqlText)

    // Execute an already-prepared statement by name alone (e.g. `{ name, values }`)
    if (!stepRequest.hasExplicitText && stepRequest.name) {
      return this.encodeNamedOnlyQuery(enc, stepRequest, wantBinary)
    }

    // Simple Query fast path: no params, no explicit name, no binary, and either prepare disabled or multi-statement
    if (!forceExtended && !hasValues && !stepRequest.name && !wantBinary && !preferPrepared) {
      enc.query(sqlText)
      return createInternalStep(stepRequest, 'simple')
    }

    return this.encodeExtendedQuery(enc, stepRequest, wantBinary, preferPrepared)
  }

  private encodeNamedOnlyQuery(
    enc: MessageEncoder,
    stepRequest: StepRequest,
    wantBinary: boolean
  ): InternalStep {
    const stmtName = stepRequest.name!
    const registry = stepRequest.typeRegistry ?? this.config.typeRegistry
    const formatForParams: WireFormat = wantBinary ? 1 : 0
    const namedCached = this.preparedCache.getByName(stmtName)
    const activeCached = namedCached && !namedCached.pending ? namedCached : undefined
    const initialParamOids = this.computeInitialParamOids(stepRequest, formatForParams)
    const { paramFormats, paramValues } = encodeQueryParams(
      registry,
      stepRequest.values ?? EMPTY_PARAM_VALUES,
      activeCached?.paramTypes ?? initialParamOids,
      initialParamOids,
      wantBinary
    )

    if (activeCached !== undefined) {
      enc
        .bind({
          portal: '',
          statement: activeCached.name,
          paramFormats,
          values: paramValues,
          resultFormats: activeCached.resultFormats,
        })
        .execute('', 0)
      return createInternalStep(
        stepRequest,
        'extended',
        activeCached.key,
        activeCached.name,
        false,
        activeCached.paramTypes,
        activeCached.fields
      )
    }

    // Statement not in client cache (e.g. SQL `PREPARE`) -> Describe + Bind + Execute without Parse
    enc
      .describe('S', stmtName)
      .bind({
        portal: '',
        statement: stmtName,
        paramFormats,
        values: paramValues,
        resultFormats: [0],
      })
      .execute('', 0)
    return createInternalStep(stepRequest, 'extended', undefined, stmtName, false, initialParamOids)
  }

  private encodeExtendedQuery(
    enc: MessageEncoder,
    stepRequest: StepRequest,
    wantBinary: boolean,
    preferPrepared: boolean
  ): InternalStep {
    const sqlText = stepRequest.text
    const formatForParams: WireFormat = wantBinary ? 1 : 0
    const initialParamOids = this.computeInitialParamOids(stepRequest, formatForParams)
    const cacheKey = PreparedStatementCache.makeKey(sqlText, initialParamOids, stepRequest.name)

    const cachedEntry = preferPrepared ? this.preparedCache.get(cacheKey) : undefined
    const cached = cachedEntry !== undefined && !cachedEntry.pending ? cachedEntry : undefined
    const hitPending = cachedEntry !== undefined && cachedEntry.pending === true
    const usedAutoPrepare = !stepRequest.name && preferPrepared

    const registry = stepRequest.typeRegistry ?? this.config.typeRegistry
    const { paramFormats, paramValues } = encodeQueryParams(
      registry,
      stepRequest.values ?? EMPTY_PARAM_VALUES,
      cached?.paramTypes ?? initialParamOids,
      initialParamOids,
      wantBinary
    )

    if (cached !== undefined) {
      // Cache hit -> 1 RTT Bind + Execute (no Parse/Describe!)
      enc
        .bind({
          portal: '',
          statement: cached.name,
          paramFormats,
          values: paramValues,
          resultFormats: cached.resultFormats,
        })
        .execute('', 0)
      return createInternalStep(
        stepRequest,
        'extended',
        cacheKey,
        cached.name,
        false,
        cached.paramTypes,
        cached.fields,
        usedAutoPrepare
      )
    }

    // Cache miss or unnamed one-shot extended query (including concurrent hits on a pending entry)
    const canSave =
      preferPrepared &&
      !hitPending &&
      (this.preparedCache.max > 0 || stepRequest.name !== undefined)
    const stmtName = canSave ? stepRequest.name || this.preparedCache.nextStatementName() : ''

    if (canSave) {
      const evicted = this.preparedCache.set({
        key: cacheKey,
        name: stmtName,
        sql: sqlText,
        paramTypes: initialParamOids,
        fields: [],
        resultFormats: [0],
        pending: true,
      })
      if (evicted !== undefined) {
        enc.close('S', evicted)
      }
    }

    // One-shot/unprepared queries execute without a prior Describe('S'), so unknown/text-only OIDs require text format
    enc
      .parse({ name: stmtName, query: sqlText, types: initialParamOids })
      .describe('S', stmtName)
      .bind({
        portal: '',
        statement: stmtName,
        paramFormats,
        values: paramValues,
        resultFormats: [0],
      })
      .execute('', 0)

    return createInternalStep(
      stepRequest,
      'extended',
      cacheKey,
      stmtName,
      canSave,
      initialParamOids,
      [],
      usedAutoPrepare
    )
  }

  private rejectBatch(batch: QueuedBatch, err: Error): void {
    this.clearPendingSteps(batch.steps)
    settleBatchFailure(batch, err)
  }

  private pipelineQueued(): void {
    while (
      this.activeBatch !== undefined &&
      this.activeBatch.pipelinable === true &&
      this.pendingCancels === 0 &&
      !this.needsCancelSyncBarrier &&
      !this.writeBlocked &&
      this.queue.length > 0 &&
      this.queue[0]!.pipelinable === true
    ) {
      const next = this.queue.shift()!
      this.inflight.push(next)
      if (next.payload) {
        this.writePacket(next.payload)
        next.payload = undefined
      }
    }
  }

  private enqueueBatch(batch: QueuedBatch): void {
    if ((this._state !== 'ready' && this._state !== 'busy') || !this.transport) {
      const err = new ConnectionError(
        'CONNECTION_CLOSED',
        `Cannot execute query on Connection in state '${this._state}'`,
        { outcome: 'not-sent' }
      )
      this.rejectBatch(batch, err)
      return
    }
    if (
      this.activeBatch === undefined &&
      this.inflight.length === 0 &&
      this.pendingCancels === 0 &&
      !this.needsCancelSyncBarrier
    ) {
      this.activeBatch = batch
      this._state = 'busy'
      if (batch.kind === 'raw') {
        if (batch.rawHandler && batch.rawController) {
          batch.rawHandler.onStart(batch.rawController)
        }
        return
      }
      if (batch.payload) {
        this.writePacket(batch.payload)
        batch.payload = undefined
      }
    } else {
      this.queue.push(batch)
      this._state = 'busy'
      this.pipelineQueued()
      this.pumpQueue()
    }
  }

  private pumpQueue(): void {
    if (
      this.activeBatch !== undefined ||
      this._state === 'closed' ||
      this._state === 'closing' ||
      this._state === 'broken'
    ) {
      return
    }

    if (this.inflight.length > 0) {
      this.activeBatch = this.inflight.shift()!
      this._state = 'busy'
      this.pipelineQueued()
      return
    }

    if (this.pendingCancels > 0 || this.writeBlocked) {
      return
    }

    if (this.needsCancelSyncBarrier) {
      this.needsCancelSyncBarrier = false
      if (this.transport) {
        const payload = new MessageEncoder({ slabSize: 16, maxRetainedSize: 16 })
          .begin()
          .sync()
          .flush()
        this.activeBatch = {
          kind: 'sync-barrier',
          steps: [],
          currentStepIndex: 0,
          expectedReadyCount: 1,
          readyCount: 0,
          continueOnError: false,
        }
        this._state = 'busy'
        this.writePacket(payload)
        return
      }
    }

    const next = this.queue.shift()
    if (next === undefined) {
      this._state = 'ready'
      this.notifyReadyWaiters(true)
      return
    }

    this.activeBatch = next
    this._state = 'busy'
    if (next.kind === 'raw') {
      if (next.rawHandler && next.rawController) {
        next.rawHandler.onStart(next.rawController)
      }
      return
    }
    if (next.payload) {
      this.writePacket(next.payload)
      next.payload = undefined
    }
    this.pipelineQueued()
  }

  private finishRawBatch(batch: QueuedBatch): void {
    if (this.activeBatch !== batch) {
      return
    }
    batch.rawCleanupAbort?.()
    if (batch.cancelSent && !batch.sawCancelError) {
      this.needsCancelSyncBarrier = true
    }
    this.activeBatch = undefined
    this.pumpQueue()
  }

  private abortRawBatch(batch: QueuedBatch): void {
    const qIdx = this.queue.indexOf(batch)
    if (qIdx !== -1) {
      this.queue.splice(qIdx, 1)
      batch.rawCleanupAbort?.()
      batch.rawHandler?.onError(
        new QueryAbortedError('QUERY_ABORTED', 'Operation aborted via AbortSignal', 'not-sent')
      )
      return
    }

    if (this.activeBatch === batch) {
      batch.rawCleanupAbort?.()
      batch.rawHandler?.onError(
        new QueryAbortedError('QUERY_ABORTED', 'Operation aborted via AbortSignal', 'unknown')
      )
      void this.dispatchCancel()
    }
  }

  private abortBatch(
    batch: QueuedBatch,
    code: 'QUERY_ABORTED' | 'QUERY_TIMEOUT',
    timeoutMs?: number
  ): void {
    const msg =
      code === 'QUERY_TIMEOUT'
        ? `Query exceeded timeout (${timeoutMs}ms)`
        : 'Query aborted via AbortSignal'

    // Case 1: still queued -> remove before writing to wire (`not-sent`)
    const qIdx = this.queue.indexOf(batch)
    if (qIdx !== -1) {
      this.queue.splice(qIdx, 1)
      const err = new QueryAbortedError(code, msg, 'not-sent')
      for (const step of batch.steps) {
        if (step.saveToCache && step.cacheKey !== undefined && step.statementName) {
          this.clearPendingEntry(step.cacheKey, step.statementName)
        }
      }
      settleBatchFailure(batch, err)
      return
    }

    // Case 2: active on wire -> reject callers immediately (`unknown` outcome) & issue out-of-band CancelRequest while draining frames
    if (this.activeBatch === batch) {
      const err = new QueryAbortedError(code, msg, 'unknown')
      settleBatchFailure(batch, err, 'uncompleted')
      void this.dispatchCancel()
    }
  }

  private writePacket(packet: Buffer): void {
    const sock = this.transport?.socket
    if (!sock) return
    if (
      packet.byteLength < CORK_FLUSH_BYTES &&
      !this.writeCorked &&
      typeof sock.cork === 'function'
    ) {
      sock.cork()
      this.writeCorked = true
      process.nextTick(this.flushCork)
    }
    const ok = sock.write(packet)
    if (!ok) {
      this.writeBlocked = true
      if (this.writeCorked) {
        this.writeCorked = false
        sock.uncork?.()
      }
    } else if (packet.byteLength >= CORK_FLUSH_BYTES && this.writeCorked) {
      this.writeCorked = false
      sock.uncork?.()
    }
  }

  private attachTransport(transport: Transport): void {
    transport.socket.on('data', this.handleSocketData)
    transport.socket.on('error', this.handleSocketError)
    transport.socket.on('close', this.handleSocketClose)
    transport.socket.on('drain', this.handleSocketDrain)
  }

  private teardownTransport(): void {
    this.writeCorked = false
    if (!this.transport) return
    const sock = this.transport.socket
    sock.removeListener('data', this.handleSocketData)
    sock.removeListener('error', this.handleSocketError)
    sock.removeListener('close', this.handleSocketClose)
    sock.removeListener('drain', this.handleSocketDrain)
    this.transport.destroy()
    this.transport = undefined
  }

  private onDrain(): void {
    this.writeBlocked = false
    if (
      this.activeBatch?.kind === 'raw' &&
      this.activeBatch.rawHandler &&
      this.activeBatch.rawController
    ) {
      this.activeBatch.rawHandler.onDrain?.(this.activeBatch.rawController)
    }
    this.pumpQueue()
  }

  private onData(chunk: Buffer): void {
    try {
      this.reader.push(chunk)
    } catch (err) {
      const preservedErr = err instanceof Error ? err : new Error(String(err))
      this._state = 'broken'
      this.teardownTransport()
      this.failPendingOperations(preservedErr)
      this.hooks.onError?.(preservedErr)
    }
  }

  private onTransportError(err: Error): void {
    if (this._state === 'closing' || this._state === 'closed') return
    this._state = 'broken'
    const wrapped =
      err instanceof ConnectionError
        ? err
        : new ConnectionError('CONNECTION_FAILED', err.message, {
            outcome: this.activeBatch || this.inflight.length > 0 ? 'unknown' : 'not-sent',
            host: this._activeEndpoint?.host,
            port: this._activeEndpoint?.port,
            cause: err,
          })
    this.teardownTransport()
    this.failPendingOperations(wrapped)
    this.hooks.onError?.(wrapped)
  }

  private onTransportClose(): void {
    if (this._state === 'closing' || this._state === 'closed') return
    this._state = 'closed'
    const closeErr = new ConnectionError(
      'CONNECTION_CLOSED',
      'Unexpected socket closure from PostgreSQL server',
      {
        outcome: this.activeBatch || this.inflight.length > 0 ? 'unknown' : 'not-sent',
        host: this._activeEndpoint?.host,
        port: this._activeEndpoint?.port,
      }
    )
    this.teardownTransport()
    this.failPendingOperations(closeErr)
    this.hooks.onEnd?.()
  }

  private failPendingOperations(err: Error): void {
    this.needsCancelSyncBarrier = false
    this.notifyReadyWaiters(false)
    if (this.connectDone) {
      const pending = this.connectDone
      this.connectDone = undefined
      pending.reject(err)
    }

    if (this.activeBatch) {
      const batch = this.activeBatch
      this.activeBatch = undefined
      settleBatchFailure(batch, err)
    }

    while (this.inflight.length > 0) {
      const batch = this.inflight.shift()!
      settleBatchFailure(batch, err)
    }

    while (this.queue.length > 0) {
      const queued = this.queue.shift()!
      settleBatchFailure(queued, err)
    }
  }

  private onBackendMessage(msg: BackendMessage): void {
    // Handle asynchronous out-of-band server messages in all states
    switch (msg.kind) {
      case 'ParameterStatus':
        this.handleParameterStatus(msg.name, msg.value)
        return
      case 'NoticeResponse':
        this.hooks.onNotice?.(msg.notice)
        return
      case 'NotificationResponse':
        this.hooks.onNotification?.({
          processId: msg.processId,
          channel: msg.channel,
          payload: msg.payload,
        })
        return
      case 'BackendKeyData':
        this._processId = msg.processId
        this._secretKey = msg.secretKey
        return
      case 'NegotiateProtocolVersion':
        this._negotiatedMinorVersion = msg.newestMinorVersion
        return
    }

    const batch = this.activeBatch
    if (batch === undefined) {
      if (msg.kind === 'ErrorResponse') {
        this.hooks.onError?.(msg.error)
      }
      return
    }

    if (batch.kind === 'sync-barrier') {
      if (msg.kind === 'ErrorResponse' || msg.kind === 'ReadyForQuery') {
        handleBatchMessage(this.batchMessageHost, batch, msg)
      }
      return
    }

    if (batch.kind === 'startup') {
      this.authSession.handleMessage(msg, this.startupAuthHost)
      return
    }

    if (batch.kind === 'raw') {
      if (msg.kind === 'ErrorResponse' && msg.error.code === SQLSTATE.QUERY_CANCELED) {
        batch.sawCancelError = true
      }
      if (msg.kind === 'ReadyForQuery') {
        this._txStatus = msg.status
      }
      if (batch.rawHandler && batch.rawController) {
        batch.rawHandler.onMessage(msg, batch.rawController)
      }
      return
    }

    handleBatchMessage(this.batchMessageHost, batch, msg)
  }

  private handleParameterStatus(name: string, value: string): void {
    this._parameters.set(name, value)
    if (name.toLowerCase() === 'client_encoding') {
      if (!isSupportedClientEncoding(value)) {
        this.unsupportedClientEncoding = value
        const encErr = new ProtocolError(
          'UNSUPPORTED_ENCODING',
          `Unsupported client_encoding "${value}": pg-neo only supports UTF8`
        )
        if (this.activeBatch?.kind === 'startup') {
          this.failStartup(encErr)
          return
        }
        const hadActiveWork =
          this.activeBatch !== undefined || this.inflight.length > 0 || this.queue.length > 0
        this._state = 'broken'
        this.teardownTransport()
        this.failPendingOperations(encErr)
        if (!hadActiveWork) {
          this.hooks.onError?.(encErr)
        }
        return
      }
      this.unsupportedClientEncoding = undefined
    }
    this.hooks.onParameterStatus?.(name, value)
  }

  private failStartup(err: Error): void {
    this._state = 'broken'
    this.activeBatch = undefined
    this.authSession.reset()
    this.teardownTransport()
    const done = this.connectDone
    this.connectDone = undefined
    done?.reject(err)
  }

  private handleCacheError(step: InternalStep): void {
    if (!step.saveToCache || step.cacheKey === undefined) return
    if (!step.parseComplete) {
      this.preparedCache.delete(step.cacheKey)
      return
    }
    const cached = this.preparedCache.get(step.cacheKey)
    if (!step.described || cached?.pending) {
      this.preparedCache.delete(step.cacheKey)
      if (step.statementName) {
        this.pendingCloseStatements.push(step.statementName)
      }
    }
  }

  private maybeSavePreparedEntry(step: InternalStep): void {
    if (!step.saveToCache || step.cacheKey === undefined || !step.statementName) return

    const wantBinary = step.request.binary ?? this.config.binaryMode
    const registry = step.request.typeRegistry ?? this.config.typeRegistry
    const resultFormats: WireFormat[] = wantBinary
      ? step.fields.map((f) => (registry.hasBinaryCodec(f.dataTypeID) ? 1 : 0))
      : step.fields.map(() => 0)

    this.preparedCache.set({
      key: step.cacheKey,
      name: step.statementName,
      sql: step.request.text,
      paramTypes: step.paramTypes,
      fields: step.fields.map((f, i) => ({ ...f, format: resultFormats[i] ?? 0 })),
      resultFormats,
      pending: false,
    })
  }

  private rowDecoderFor(step: InternalStep): RowDecoder {
    const registry = step.request.typeRegistry ?? this.config.typeRegistry
    const rowMode = step.request.rowMode ?? 'object'
    const cached = this.rowDecoders.get(step.fields)
    if (cached?.registry === registry && cached.rowMode === rowMode) return cached
    const decoder = new RowDecoder({ fields: step.fields, registry, rowMode })
    this.rowDecoders.set(step.fields, decoder)
    return decoder
  }

  private onRawDataRow(
    buf: Buffer,
    payloadOffset: number,
    payloadByteLength: number,
    fieldCount: number
  ): void {
    const batch = this.activeBatch
    if (batch === undefined) return
    if (batch.kind === 'raw') {
      if (batch.rawHandler && batch.rawController) {
        const row = new BorrowedDataRow(buf, payloadOffset, payloadByteLength, fieldCount)
        batch.rawHandler.onDataRow(row, batch.rawController)
      }
      return
    }
    const step = batch.steps[batch.currentStepIndex]
    if (step === undefined || step.completed) return

    if (
      !enforceRowBudgets(
        batch,
        step,
        payloadByteLength,
        this.config.maxRows,
        this.config.maxResultBytes
      )
    ) {
      return
    }

    try {
      let decoder = step.rowDecoder
      if (decoder?.fields !== step.fields) {
        decoder = this.rowDecoderFor(step)
        step.rowDecoder = decoder
      }
      const materialized = decoder.decodeRaw(buf, payloadOffset, fieldCount)
      if (step.request.onRow !== undefined) {
        step.request.onRow(materialized)
      } else {
        step.rows.push(materialized)
      }
    } catch (err) {
      failStepInBatch(batch, step, err instanceof Error ? err : new Error(String(err)))
    }
  }
}
