import { EventEmitter } from 'node:events'
import type { NoticeMessageFields, TransactionStatus } from '@pg-neo/protocol'
import {
  AuthenticationError,
  Connection,
  type ConnectionConfig,
  type ConnectionHooks,
  DatabaseError,
  escapeIdentifier,
  escapeLiteral,
  type QueryResult,
  type ResolvedConnectionConfig,
  resolveConnectionConfig,
} from 'pg-neo'
import { Cursor as CompatCursor } from './cursor.js'
import { type Result, toCompatResult } from './result.js'
import { QueryStream as CompatQueryStream } from './stream.js'
import { type CompatQueryConfig, type Submittable, submitSubmittable } from './submittable.js'
import {
  buildCompatTypeRegistry,
  type CustomTypesConfig,
  type TypeFormat,
  TypeOverrides,
  type TypeParser,
} from './types.js'
import {
  applyCompatDefaults,
  captureCallerStack,
  isSubmittable,
  normalizeTypeOverrides,
  toCallbackOrPromise,
  toError,
} from './utils.js'

export interface Notification {
  processId: number
  channel: string
  payload: string | undefined
  name: 'notification'
}

export interface ClientConfig extends Omit<ConnectionConfig, 'types' | 'binaryMode'> {
  binary?: boolean | undefined
  binaryMode?: boolean | undefined
  types?: CustomTypesConfig | TypeOverrides | ConnectionConfig['types'] | undefined
}

export interface QueryConfig<I extends readonly unknown[] = readonly unknown[]>
  extends CompatQueryConfig<I> {
  text?: string | undefined
  values?: I | undefined
}

export interface QueryArrayConfig<I extends readonly unknown[] = readonly unknown[]>
  extends QueryConfig<I> {
  rowMode: 'array'
}

export type CompatQueryCallback<R = Record<string, unknown>> = (
  err: Error | null,
  result: Result<R>
) => void

type ConnectionNotification = Parameters<NonNullable<ConnectionHooks['onNotification']>>[0]

/**
 * Internal constructor argument for `Client.fromConnection`. The symbol key keeps it out of
 * reach of user configs; the public `ClientConfig` type never includes it.
 */
const kExistingConnection = Symbol('kExistingConnection')

interface ExistingConnectionInit {
  conn: Connection
  types?: CustomTypesConfig | TypeOverrides | undefined
  forwardConnectionErrors?: boolean | undefined
  attachHooks?: boolean | undefined
}

interface ExistingConnectionArg {
  [kExistingConnection]: ExistingConnectionInit
}

function isExistingConnectionArg(value: unknown): value is ExistingConnectionArg {
  return typeof value === 'object' && value !== null && kExistingConnection in value
}

/**
 * Unwraps `pg-neo`'s `AuthenticationError` to its underlying PostgreSQL `DatabaseError`
 * (preserving SQLSTATE `28P01` / `28xxx` codes) for `pg` v8 compatibility.
 */
export function unwrapCompatError(err: unknown): Error {
  if (err instanceof AuthenticationError && err.cause instanceof DatabaseError) {
    return err.cause
  }
  return toError(err)
}

/** Builds a `pg` v8 compatible `notice` Error instance (`name = 'notice'`). */
export function toCompatNotice(msg: NoticeMessageFields): DatabaseError {
  const fields: Record<string, unknown> = { ...msg }
  delete fields.message
  const notice = new DatabaseError(msg.message ?? '', 0, fields)
  notice.name = 'notice'
  return notice
}

function toCompatNotification(notification: ConnectionNotification): Notification {
  return {
    name: 'notification',
    processId: notification.processId,
    channel: notification.channel,
    payload: notification.payload,
  }
}

function buildConnectionParameters(resolved: ResolvedConnectionConfig): {
  host: string
  port: number
  database: string
  user: string
  ssl: unknown
  binaryDefault: boolean
  connectionParameters: Record<string, unknown>
} {
  const host = resolved.endpoints[0]?.host ?? 'localhost'
  const port = resolved.endpoints[0]?.port ?? 5432
  return {
    host,
    port,
    database: resolved.database,
    user: resolved.user,
    ssl: resolved.ssl,
    binaryDefault: resolved.binaryMode,
    connectionParameters: {
      host,
      port,
      database: resolved.database,
      user: resolved.user,
      ssl: resolved.ssl,
      binary: resolved.binaryMode,
    },
  }
}

/**
 * `pg` v8 compatible `Client` backed by `pg-neo` `Connection`.
 * Used both standalone and as the runtime class of borrowed `PoolClient` instances (`client instanceof Client === true`).
 */
export class Client extends EventEmitter implements AsyncDisposable {
  readonly types: TypeOverrides
  readonly host: string
  readonly port: number
  readonly database: string
  readonly user: string
  readonly ssl: unknown
  readonly connectionParameters: Record<string, unknown>

  release?: ((err?: Error | boolean) => void) | undefined

  private readonly conn: Connection
  private readonly binaryDefault: boolean
  private connectStarted = false
  private connected = false
  private ending = false
  private endEmitted = false

  constructor(config?: string | ClientConfig) {
    super()

    if (isExistingConnectionArg(config)) {
      const init = config[kExistingConnection]
      const params = buildConnectionParameters(init.conn.config)
      this.types = normalizeTypeOverrides(init.types) ?? new TypeOverrides()
      this.binaryDefault = params.binaryDefault
      this.host = params.host
      this.port = params.port
      this.database = params.database
      this.user = params.user
      this.ssl = params.ssl
      this.connectionParameters = params.connectionParameters
      this.conn = init.conn
      this.connectStarted = true
      this.connected = true
      if (init.attachHooks !== false) {
        this.wrapExistingConnectionHooks(init)
      }
      return
    }

    this.types =
      normalizeTypeOverrides(typeof config === 'string' ? undefined : config?.types) ??
      new TypeOverrides()

    const mergedConfig = applyCompatDefaults(config, 'connection')
    mergedConfig.types = buildCompatTypeRegistry(this.types)
    const resolved = resolveConnectionConfig(mergedConfig)

    const params = buildConnectionParameters(resolved)
    this.binaryDefault = params.binaryDefault
    this.host = params.host
    this.port = params.port
    this.database = params.database
    this.user = params.user
    this.ssl = params.ssl
    this.connectionParameters = params.connectionParameters

    const hooks: ConnectionHooks = {
      onNotice: (notice) => {
        this.emit('notice', toCompatNotice(notice))
      },
      onNotification: (notification) => {
        this.emit('notification', toCompatNotification(notification))
      },
      onError: (err) => {
        this.emitConnectionError(err)
      },
      onEnd: () => {
        this.emitEndOnce()
      },
    }

    this.conn = new Connection(mergedConfig, hooks)
  }

  /** Chains onto hooks already set by `Pool` instead of replacing them. */
  private wrapExistingConnectionHooks(init: ExistingConnectionInit): void {
    const { conn, forwardConnectionErrors } = init
    const prevNotice = conn.hooks.onNotice
    const prevNotification = conn.hooks.onNotification
    const prevError = conn.hooks.onError
    const prevEnd = conn.hooks.onEnd

    conn.hooks.onNotice = (notice) => {
      prevNotice?.(notice)
      this.emit('notice', toCompatNotice(notice))
    }
    conn.hooks.onNotification = (notification) => {
      prevNotification?.(notification)
      this.emit('notification', toCompatNotification(notification))
    }
    if (forwardConnectionErrors) {
      conn.hooks.onError = (err) => {
        prevError?.(err)
        this.emitConnectionError(err)
      }
    }
    conn.hooks.onEnd = () => {
      prevEnd?.()
      this.emitEndOnce()
    }
  }

  /** @internal Wraps an already-connected `pg-neo` `Connection` (used by `Pool`). */
  static fromConnection(
    conn: Connection,
    options: {
      types?: CustomTypesConfig | TypeOverrides | undefined
      forwardConnectionErrors?: boolean | undefined
      attachHooks?: boolean | undefined
    } = {}
  ): Client {
    const arg: ExistingConnectionArg = { [kExistingConnection]: { conn, ...options } }
    return new Client(arg as unknown as ClientConfig)
  }

  get processID(): number | null {
    return this.conn.processId ?? null
  }

  get secretKey(): Uint8Array | null {
    return this.conn.secretKey ?? null
  }

  /** @internal Exposes underlying native `Connection`. */
  get nativeConnection(): Connection {
    return this.conn
  }

  connect(): Promise<void>
  connect(callback: (err?: Error | null) => void): void
  connect(callback?: (err?: Error | null) => void): Promise<void> | void {
    return toCallbackOrPromise(this.performConnect(), callback)
  }

  private async performConnect(): Promise<void> {
    if (this.connectStarted) {
      throw new Error('Client has already been connected. You cannot reuse a client.')
    }
    this.connectStarted = true
    try {
      await this.conn.connect()
    } catch (err) {
      throw unwrapCompatError(err)
    }
    this.connected = true
    this.emit('connect')
  }

  query<S extends Submittable>(submittable: S): S
  query<R = Record<string, unknown>, I extends readonly unknown[] = readonly unknown[]>(
    queryTextOrConfig: string | QueryConfig<I>,
    values?: I
  ): Promise<Result<R>>
  query<R extends unknown[] = unknown[], I extends readonly unknown[] = readonly unknown[]>(
    queryConfig: QueryArrayConfig<I>,
    values?: I
  ): Promise<Result<R>>
  query<R = Record<string, unknown>>(
    queryTextOrConfig: string | QueryConfig,
    callback: CompatQueryCallback<R>
  ): void
  query<R = Record<string, unknown>, I extends readonly unknown[] = readonly unknown[]>(
    queryText: string,
    values: I,
    callback: CompatQueryCallback<R>
  ): void
  query<R = Record<string, unknown>>(
    textOrConfig: string | QueryConfig | Submittable,
    valuesOrCallback?: readonly unknown[] | CompatQueryCallback<R>,
    callback?: CompatQueryCallback<R>
  ): Submittable | Promise<Result<R>> | undefined {
    if (isSubmittable(textOrConfig)) {
      if (textOrConfig instanceof CompatCursor || textOrConfig instanceof CompatQueryStream) {
        textOrConfig._attachConnection(this.conn, this.types)
      } else {
        submitSubmittable(this.conn, textOrConfig)
      }
      return textOrConfig
    }

    let values: readonly unknown[] | undefined
    let cb: CompatQueryCallback<R> | undefined
    if (typeof valuesOrCallback === 'function') {
      cb = valuesOrCallback
    } else {
      values = valuesOrCallback
      cb = callback
    }

    const promise = captureCallerStack(this.executeQuery<R>(textOrConfig, values))
    return toCallbackOrPromise(promise, cb)
  }

  private async executeQuery<R>(
    textOrConfig: string | QueryConfig,
    valuesArg?: readonly unknown[]
  ): Promise<Result<R>> {
    const isString = typeof textOrConfig === 'string'
    const text = isString ? textOrConfig : textOrConfig.text
    const values = isString ? valuesArg : (textOrConfig.values ?? valuesArg)
    const rowMode = isString ? undefined : textOrConfig.rowMode
    const name = isString ? undefined : textOrConfig.name
    const typesConfig = isString ? undefined : textOrConfig.types
    const rowAsArray = rowMode === 'array'
    const registry = buildCompatTypeRegistry(typesConfig ?? this.types)
    const simpleResults: Result<R>[] = []

    const res: QueryResult<R> = await this.conn.query<R>({
      text,
      values,
      rowMode,
      name,
      typeRegistry: registry,
      binary: isString ? undefined : textOrConfig.binary,
      onSimpleResult: (simpleRes) => {
        simpleResults.push(toCompatResult<R>(simpleRes, rowAsArray))
      },
    })

    if (simpleResults.length > 1) {
      return simpleResults as unknown as Result<R>
    }
    if (simpleResults.length === 1) {
      return simpleResults[0]!
    }
    return toCompatResult<R>(res, rowAsArray)
  }

  end(): Promise<void>
  end(callback: (err?: Error | null) => void): void
  end(callback?: (err?: Error | null) => void): Promise<void> | void {
    return toCallbackOrPromise(this.performEnd(), callback)
  }

  private async performEnd(): Promise<void> {
    if (this.ending) {
      return
    }
    this.ending = true
    await this.conn.close()
    this.emitEndOnce()
  }

  async cancel(targetClient?: Client, _query?: unknown): Promise<void> {
    await (targetClient ?? this).conn.cancel()
  }

  setTypeParser(oid: number, formatOrFn: TypeFormat | TypeParser, parseFn?: TypeParser): void {
    this.types.setTypeParser(oid, formatOrFn, parseFn)
  }

  getTypeParser(oid: number, format?: TypeFormat): TypeParser {
    return this.types.getTypeParser(oid, format)
  }

  escapeIdentifier(str: string): string {
    return escapeIdentifier(str)
  }

  escapeLiteral(str: string): string {
    return escapeLiteral(str)
  }

  ref(): void {
    this.conn.ref()
  }

  unref(): void {
    this.conn.unref()
  }

  getTransactionStatus(): TransactionStatus {
    return this.conn.txStatus
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.end()
  }

  /** @internal Emits `'end'` at most once (used by `Pool` when a checked-out connection drops). */
  _emitEndOnce(): void {
    this.emitEndOnce()
  }

  private emitConnectionError(err: unknown): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', unwrapCompatError(err))
    }
  }

  private emitEndOnce(): void {
    if (this.endEmitted) {
      return
    }
    this.endEmitted = true
    if (this.connected) {
      this.emit('end')
    }
  }
}

export default Client
