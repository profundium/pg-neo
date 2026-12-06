import { EventEmitter } from 'node:events'
import {
  type Connection,
  Pool as PgNextPool,
  type PoolConfig as PgNextPoolConfig,
  type PoolHooks,
} from 'pg-neo'
import {
  Client,
  type ClientConfig,
  type CompatQueryCallback,
  type QueryArrayConfig,
  type QueryConfig,
  toCompatNotice,
  unwrapCompatError,
} from './client.js'
import { Cursor as CompatCursor } from './cursor.js'
import { Query } from './query.js'
import type { Result } from './result.js'
import { QueryStream as CompatQueryStream } from './stream.js'
import type { CompatWireConnection, Submittable } from './submittable.js'
import { buildCompatTypeRegistry, type CustomTypesConfig, type TypeOverrides } from './types.js'
import {
  applyCompatDefaults,
  captureCallerStack,
  copyOwnProps,
  isSubmittable,
  normalizeTypeOverrides,
  toCallbackOrPromise,
  toError,
} from './utils.js'

export interface PoolConfig extends Omit<PgNextPoolConfig, 'types' | 'binaryMode'> {
  binary?: boolean | undefined
  binaryMode?: boolean | undefined
  types?: CustomTypesConfig | TypeOverrides | PgNextPoolConfig['types'] | undefined
  maxUses?: number | undefined
  idleTimeoutMillis?: number | undefined
  allowExitOnIdle?: boolean | undefined
}

export interface PoolClient extends Client {
  release(err?: Error | boolean): void
}

function isHandleStyleSubmittable(sub: Submittable): boolean {
  return (
    typeof sub.handleReadyForQuery === 'function' ||
    typeof sub.handleError === 'function' ||
    typeof sub.handleRowDescription === 'function' ||
    typeof sub.handleCopyInResponse === 'function' ||
    typeof (sub as { pipe?: unknown }).pipe === 'function'
  )
}

/**
 * Releases a leased client at most once. The client's last `'error'` while leased is passed to
 * `release` (which destroys the connection) unless the caller supplies its own error.
 */
function attachLeasedClientRelease(client: PoolClient): (err?: Error) => void {
  let released = false
  let clientError: Error | undefined
  const onClientError = (err: Error) => {
    clientError = err
  }
  client.on('error', onClientError)
  return (err) => {
    if (released) {
      return
    }
    released = true
    client.removeListener('error', onClientError)
    client.release(err ?? clientError)
  }
}

/** `pg` v8 compatible `Pool` wrapping `pg-neo` `Pool`, with `PoolClient instanceof Client`. */
export class Pool extends EventEmitter implements AsyncDisposable {
  readonly options: PoolConfig
  private readonly nativePool: PgNextPool
  private readonly maxUses: number
  private readonly typesConfig: TypeOverrides | undefined
  private readonly connClients = new WeakMap<Connection, Client>()
  private readonly checkedOutClients = new Map<Connection, PoolClient>()
  private readonly hookedConns = new WeakSet<Connection>()
  private readonly connUses = new WeakMap<Connection, number>()
  private readonly lastReleaseErrors = new WeakMap<Connection, Error | undefined>()

  private _expiredCount = 0
  private _ending = false
  private _ended = false
  private endPromise: Promise<void> | undefined

  constructor(config?: PoolConfig) {
    super()
    this.options = copyOwnProps(config)
    this.maxUses = config?.maxUses ?? 0
    this.typesConfig = normalizeTypeOverrides(config?.types)

    const pgNextConfig = applyCompatDefaults(config, 'pool')
    pgNextConfig.types = buildCompatTypeRegistry(this.typesConfig)

    const hooks: PoolHooks = {
      onCreate: (conn) => {
        this.connUses.set(conn, 0)
        const client = this.getOrCreateCompatClient(conn)
        this.emit('connect', client)
      },
      onAcquire: (conn) => {
        const client = this.getOrCreateCompatClient(conn)
        this.emit('acquire', client)
      },
      onRelease: (conn) => {
        const client = this.getOrCreateCompatClient(conn)
        const relErr = this.lastReleaseErrors.get(conn)
        this.lastReleaseErrors.delete(conn)
        this.emit('release', relErr, client)
      },
      onDestroy: (conn) => {
        const client = this.getOrCreateCompatClient(conn)
        this.emit('remove', client)
      },
      onError: (err, conn) => {
        const compatErr = unwrapCompatError(err)
        if (conn !== undefined) {
          const activeClient = this.checkedOutClients.get(conn)
          if (activeClient !== undefined) {
            activeClient.emit('error', compatErr)
            return
          }
        }
        const client = conn !== undefined ? this.getOrCreateCompatClient(conn) : undefined
        this.emit('error', compatErr, client)
      },
    }

    const finalPoolConfig = copyOwnProps(pgNextConfig)
    finalPoolConfig.hooks = hooks
    this.nativePool = new PgNextPool(finalPoolConfig)
  }

  get totalCount(): number {
    return this.nativePool.totalCount
  }

  get idleCount(): number {
    return this.nativePool.idleCount
  }

  get waitingCount(): number {
    return this.nativePool.waitingCount
  }

  get expiredCount(): number {
    return this._expiredCount
  }

  get ending(): boolean {
    return this._ending
  }

  get ended(): boolean {
    return this._ended
  }

  private ensureConnHooks(conn: Connection): void {
    if (this.hookedConns.has(conn)) {
      return
    }
    this.hookedConns.add(conn)

    const prevNotice = conn.hooks.onNotice
    const prevNotification = conn.hooks.onNotification
    const prevEnd = conn.hooks.onEnd

    conn.hooks.onNotice = (notice) => {
      prevNotice?.(notice)
      const target = this.checkedOutClients.get(conn) ?? this.connClients.get(conn)
      target?.emit('notice', toCompatNotice(notice))
    }
    conn.hooks.onNotification = (notification) => {
      prevNotification?.(notification)
      const target = this.checkedOutClients.get(conn) ?? this.connClients.get(conn)
      target?.emit('notification', {
        name: 'notification',
        processId: notification.processId,
        channel: notification.channel,
        payload: notification.payload,
      })
    }
    conn.hooks.onEnd = () => {
      prevEnd?.()
      const active = this.checkedOutClients.get(conn)
      const stored = this.connClients.get(conn)
      this.checkedOutClients.delete(conn)
      active?._emitEndOnce()
      if (stored !== undefined && stored !== active) {
        stored._emitEndOnce()
      }
    }
  }

  private getOrCreateCompatClient(conn: Connection): Client {
    this.ensureConnHooks(conn)
    let client = this.connClients.get(conn)
    if (client === undefined) {
      client = Client.fromConnection(conn, {
        types: this.typesConfig,
        attachHooks: false,
      })
      this.connClients.set(conn, client)
    }
    return client
  }

  connect(): Promise<PoolClient>
  connect(
    callback: (
      err: Error | null,
      client: PoolClient | undefined,
      done: (releaseErr?: Error | boolean) => void
    ) => void
  ): void
  connect(
    callback?: (
      err: Error | null,
      client: PoolClient | undefined,
      done: (releaseErr?: Error | boolean) => void
    ) => void
  ): Promise<PoolClient> | undefined {
    const promise = captureCallerStack(this.performConnect())
    if (callback !== undefined) {
      promise.then(
        (client) => callback(null, client, (releaseErr) => client.release(releaseErr)),
        (err) => callback(toError(err), undefined, () => {})
      )
      return
    }
    return promise
  }

  private async performConnect(): Promise<PoolClient> {
    let nativeClient: Awaited<ReturnType<PgNextPool['connect']>>
    try {
      nativeClient = await this.nativePool.connect()
    } catch (err) {
      throw unwrapCompatError(err)
    }
    const conn = nativeClient.connection
    const client = this.getOrCreateCompatClient(conn) as PoolClient
    this.checkedOutClients.set(conn, client)

    let released = false
    client.release = (errOrDestroy?: Error | boolean) => {
      if (released) {
        throw new Error('Release called on client which has already been released to the pool.')
      }
      released = true
      if (this.checkedOutClients.get(conn) === client) {
        this.checkedOutClients.delete(conn)
      }

      const uses = (this.connUses.get(conn) ?? 0) + 1
      this.connUses.set(conn, uses)
      const exceededMaxUses = this.maxUses > 0 && uses >= this.maxUses
      if (exceededMaxUses) {
        this._expiredCount++
      }

      const releaseError = errOrDestroy instanceof Error ? errOrDestroy : undefined
      this.lastReleaseErrors.set(conn, releaseError)
      nativeClient.release(Boolean(errOrDestroy) || exceededMaxUses)
    }

    return client
  }

  query<S extends Submittable>(submittable: S): S extends Query<infer R> ? Promise<Result<R>> : S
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
  ): unknown {
    if (isSubmittable(textOrConfig)) {
      return this.submitSubmittableOnPool(textOrConfig)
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

  private submitSubmittableOnPool(submittable: Submittable): unknown {
    if (submittable instanceof Query) {
      return this.submitQueryOnPool(submittable)
    }
    if (submittable instanceof CompatCursor || submittable instanceof CompatQueryStream) {
      return this.submitCursorOnPool(submittable)
    }
    if (isHandleStyleSubmittable(submittable)) {
      this.submitHandleStyleOnPool(submittable)
      return submittable
    }
    return this.submitGenericOnPool(submittable)
  }

  private submitQueryOnPool(submittable: Query): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.connect().then(
        (client) => {
          const releaseOnce = attachLeasedClientRelease(client)
          submittable.once('end', (res) => {
            releaseOnce()
            resolve(res)
          })
          submittable.once('error', (err) => {
            releaseOnce(err instanceof Error ? err : undefined)
            reject(err)
          })
          client.query(submittable)
        },
        (err) => {
          if (submittable.listenerCount('error') > 0) {
            submittable.emit('error', err)
          }
          reject(err)
        }
      )
    })
  }

  private submitCursorOnPool(
    submittable: CompatCursor | CompatQueryStream
  ): CompatCursor | CompatQueryStream {
    submittable._markPendingAttach()
    const emitter: EventEmitter = submittable
    this.connect().then(
      (client) => {
        const releaseOnce = attachLeasedClientRelease(client)
        emitter.once('end', () => releaseOnce())
        emitter.once('close', () => releaseOnce())
        emitter.once('error', (err: unknown) => releaseOnce(toError(err)))
        client.query(submittable)
      },
      (err) => {
        submittable._failAttach(err)
      }
    )
    return submittable
  }

  private submitHandleStyleOnPool(submittable: Submittable): void {
    this.connect().then(
      (client) => {
        const releaseOnce = attachLeasedClientRelease(client)

        const origReady = submittable.handleReadyForQuery
        const origError = submittable.handleError
        submittable.handleReadyForQuery = (wireConn) => {
          releaseOnce()
          origReady?.call(submittable, wireConn)
        }
        submittable.handleError = (err, wireConn) => {
          releaseOnce(err)
          origError?.call(submittable, err, wireConn)
        }

        if (submittable instanceof EventEmitter) {
          submittable.once('close', () => releaseOnce())
          submittable.once('error', (err) => releaseOnce(err instanceof Error ? err : undefined))
        }
        client.query(submittable)
      },
      (err) => {
        const connectErr = toError(err)
        if (typeof submittable.handleError === 'function') {
          submittable.handleError(connectErr, undefined as unknown as CompatWireConnection)
        } else if (submittable instanceof EventEmitter && submittable.listenerCount('error') > 0) {
          submittable.emit('error', connectErr)
        }
      }
    )
  }

  private submitGenericOnPool(submittable: Submittable): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.connect().then(
        (client) => {
          const releaseOnce = attachLeasedClientRelease(client)
          if (submittable instanceof EventEmitter) {
            submittable.once('end', (res) => {
              releaseOnce()
              resolve(res)
            })
            submittable.once('close', () => {
              releaseOnce()
              resolve(submittable)
            })
            submittable.once('error', (err) => {
              releaseOnce(err instanceof Error ? err : undefined)
              reject(err)
            })
          } else {
            queueMicrotask(() => {
              releaseOnce()
              resolve(submittable)
            })
          }
          client.query(submittable)
        },
        (err) => reject(err)
      )
    })
  }

  private async executeQuery<R>(
    textOrConfig: string | QueryConfig,
    values?: readonly unknown[]
  ): Promise<Result<R>> {
    const client = await this.connect()
    const releaseOnce = attachLeasedClientRelease(client)
    try {
      return await client.query<R>(textOrConfig as QueryConfig, values as readonly unknown[])
    } finally {
      releaseOnce()
    }
  }

  end(): Promise<void>
  end(callback: (err?: Error | null) => void): void
  end(callback?: (err?: Error | null) => void): Promise<void> | void {
    return toCallbackOrPromise(this.performEnd(), callback)
  }

  private performEnd(): Promise<void> {
    if (this._ending || this._ended) {
      return Promise.reject(new Error('Called end on pool more than once'))
    }
    this._ending = true
    this.endPromise = this.nativePool.end().then(() => {
      this._ended = true
    })
    return this.endPromise
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (!this._ending && !this._ended) {
      await this.end()
    } else if (this.endPromise !== undefined) {
      await this.endPromise
    }
  }
}

export default Pool
export type { ClientConfig }
