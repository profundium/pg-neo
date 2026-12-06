import { Readable } from 'node:stream'
import type { FieldDescription } from '@pg-neo/protocol'
import type { RawBatchConnection } from './connection.js'
import { Cursor, type CursorOptions } from './cursor.js'

const DEFAULT_HIGH_WATER_MARK = 100

/** Configuration options for `pg-neo/stream` `QueryStream`. */
export interface QueryStreamOptions extends CursorOptions {
  highWaterMark?: number | undefined
  batchSize?: number | undefined
}

/**
 * Node.js `Readable` stream in `objectMode` backed by a protocol `Cursor`.
 * Automatically applies TCP/portal backpressure based on downstream consumption.
 */
export class QueryStream<T = Record<string, unknown>> extends Readable implements AsyncDisposable {
  readonly cursor: Cursor<T>
  private readonly batchSize: number
  private reading = false

  constructor(
    conn: RawBatchConnection,
    sql: string,
    values: readonly unknown[] = [],
    options: QueryStreamOptions = {}
  ) {
    const batchSize =
      options.batchSize !== undefined && options.batchSize > 0
        ? Math.floor(options.batchSize)
        : options.highWaterMark !== undefined && options.highWaterMark > 0
          ? Math.floor(options.highWaterMark)
          : DEFAULT_HIGH_WATER_MARK
    const highWaterMark =
      options.highWaterMark !== undefined && options.highWaterMark > 0
        ? Math.floor(options.highWaterMark)
        : batchSize

    super({
      objectMode: true,
      highWaterMark,
    })

    this.batchSize = batchSize
    this.cursor = new Cursor<T>(conn, sql, values, {
      ...options,
      batchSize,
    })
  }

  /** Column metadata discovered by the underlying cursor. */
  get fields(): readonly FieldDescription[] | undefined {
    return this.cursor.fields
  }

  override _read(size: number): void {
    if (this.reading || this.destroyed || this.readableEnded) {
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
      if (rows.length === 0 || this.cursor.exhausted) {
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
