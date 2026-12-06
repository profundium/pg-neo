import { Readable } from 'node:stream'
import type { RawBatchConnection } from 'pg-neo'
import { Cursor, type CursorConfig } from './cursor.js'
import type { CompatWireConnection, Submittable } from './submittable.js'
import type { CustomTypesConfig, TypeOverrides } from './types.js'

const DEFAULT_HIGH_WATER_MARK = 100

export interface QueryStreamConfig extends CursorConfig {
  highWaterMark?: number | undefined
  batchSize?: number | undefined
}

/**
 * `pg-query-stream` compatible `Readable` stream in `objectMode` backed by
 * compat `Cursor`, supporting backpressure and clean early `.destroy()`.
 */
export class QueryStream<T = Record<string, unknown>>
  extends Readable
  implements Submittable, AsyncDisposable
{
  readonly cursor: Cursor<T>
  private readonly batchSize: number
  private attached = false
  private pendingReadSize: number | undefined
  private reading = false

  constructor(text: string, values: readonly unknown[] = [], config: QueryStreamConfig = {}) {
    const batchSize =
      config.batchSize !== undefined && config.batchSize > 0
        ? Math.floor(config.batchSize)
        : config.highWaterMark !== undefined && config.highWaterMark > 0
          ? Math.floor(config.highWaterMark)
          : DEFAULT_HIGH_WATER_MARK
    const highWaterMark =
      config.highWaterMark !== undefined && config.highWaterMark > 0
        ? Math.floor(config.highWaterMark)
        : batchSize

    super({
      objectMode: true,
      highWaterMark,
    })

    this.batchSize = batchSize
    this.cursor = new Cursor<T>(text, values, {
      ...config,
      batchSize,
    })
  }

  /** @internal Marks the stream as waiting for pool checkout. */
  _markPendingAttach(): void {
    this.cursor._markPendingAttach()
  }

  /** @internal Propagates pool checkout failure into the stream. */
  _failAttach(error: unknown): void {
    this.cursor._failAttach(error)
    const err = error instanceof Error ? error : new Error(String(error))
    if (!this.destroyed) {
      this.destroy(err)
    }
  }

  /** @internal Attaches to native `pg-neo` `Connection` and starts pending reads. */
  _attachConnection(
    conn: RawBatchConnection,
    clientTypes?: CustomTypesConfig | TypeOverrides
  ): void {
    this.cursor._attachConnection(conn, clientTypes)
    this.attached = true
    if (this.pendingReadSize !== undefined && !this.destroyed && !this.readableEnded) {
      const size = this.pendingReadSize
      this.pendingReadSize = undefined
      this._read(size)
    }
  }

  submit(connection: CompatWireConnection): void {
    this.cursor.submit(connection)
    this.attached = true
    if (this.pendingReadSize !== undefined && !this.destroyed && !this.readableEnded) {
      const size = this.pendingReadSize
      this.pendingReadSize = undefined
      this._read(size)
    }
  }

  override _read(size: number): void {
    if (this.reading || this.destroyed || this.readableEnded) {
      return
    }
    if (!this.attached) {
      this.pendingReadSize = size
      return
    }
    const readCount = size > 0 ? Math.min(size, this.batchSize) : this.batchSize
    void this.pump(readCount)
  }

  private async pump(count: number): Promise<void> {
    this.reading = true
    let continueReading = false
    try {
      const rows = await this.cursor.read(count)
      if (this.destroyed) {
        return
      }
      let wantMore = true
      for (let i = 0; i < rows.length; i++) {
        if (!this.push(rows[i])) {
          wantMore = false
        }
      }
      if (rows.length === 0) {
        this.push(null)
        return
      }
      continueReading = wantMore && !this.destroyed && !this.readableEnded
    } catch (error) {
      if (!this.destroyed) {
        this.destroy(error instanceof Error ? error : new Error(String(error)))
      }
    } finally {
      this.reading = false
    }
    if (continueReading && !this.destroyed && !this.readableEnded) {
      this._read(this.batchSize)
    }
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.cursor.close().then(
      () => callback(error),
      (closeErr) =>
        callback(error ?? (closeErr instanceof Error ? closeErr : new Error(String(closeErr))))
    )
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.destroyed) {
      return
    }
    await new Promise<void>((resolve, reject) => {
      const onClose = () => {
        cleanup()
        resolve()
      }
      const onError = (err: Error) => {
        cleanup()
        reject(err)
      }
      const cleanup = () => {
        this.off('close', onClose)
        this.off('error', onError)
      }
      this.once('close', onClose)
      this.once('error', onError)
      this.destroy()
    })
  }
}

export default QueryStream
