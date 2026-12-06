import { EventEmitter } from 'node:events'
import type { Duplex } from 'node:stream'
import type { BackendMessage, BorrowedDataRow, FieldDescription } from '@pg-neo/protocol'
import type { WireFormat } from '@pg-neo/types'
import type { RawBatchConnection, RawBatchController, RawBatchHandler } from 'pg-neo'
import type { Result } from './result.js'
import type { CustomTypesConfig, TypeOverrides } from './types.js'

export { Query } from './query.js'

export interface Submittable {
  // biome-ignore lint/suspicious/noConfusingVoidType: match @types/pg Submittable.submit signature
  submit(connection: CompatWireConnection): Error | void
  handleRowDescription?(msg: {
    name?: string
    fields: readonly FieldDescription[]
    fieldCount: number
  }): void
  handleDataRow?(msg: {
    name?: string
    fields: Array<string | Buffer | null>
    fieldCount: number
  }): void
  handleCommandComplete?(
    msg: { name?: string; text: string },
    connection: CompatWireConnection
  ): void
  handleReadyForQuery?(connection: CompatWireConnection): void
  handleError?(err: Error, connection: CompatWireConnection): void
  handlePortalSuspended?(connection: CompatWireConnection): void
  handleEmptyQuery?(connection: CompatWireConnection): void
  handleCopyInResponse?(connection: CompatWireConnection): void
  handleCopyData?(
    msg: { name?: string; chunk: Buffer; binary?: boolean },
    connection: CompatWireConnection
  ): void
}

export interface CompatQueryConfig<V extends readonly unknown[] = readonly unknown[]> {
  text?: string | undefined
  values?: V | undefined
  name?: string | undefined
  rowMode?: 'array' | undefined
  types?: CustomTypesConfig | TypeOverrides | undefined
  binary?: boolean | undefined
}

/**
 * Routes a submittable error to `handleError` and mirrors it as an `'error'` event on the wire
 * connection. Without `handleError`, the event is always emitted, so an unlistened error throws.
 */
function dispatchSubmittableError(
  submittable: Submittable | undefined,
  wireConn: CompatWireConnection,
  err: Error
): void {
  if (typeof submittable?.handleError === 'function') {
    submittable.handleError(err, wireConn)
    if (wireConn.listenerCount('error') > 0) {
      wireConn.emit('error', err)
    }
    return
  }
  wireConn.emit('error', err)
}

/**
 * Cold-path `pg` wire-connection facade backed by `Connection.enqueueRawBatch`.
 * Allows external submittables (`pg-cursor`, `pg-query-stream`, `pg-copy-streams`)
 * to speak `pg` wire messages without bypassing `Connection`'s queue or startup state.
 */
export class CompatWireConnection extends EventEmitter {
  readonly parsedStatements: Record<string, string> = {}
  readonly submittedNamedStatements: Record<string, string> = {}
  private readonly ctrl: RawBatchController
  private readonly submittable: Submittable | undefined
  private currentFields: readonly FieldDescription[] = []
  private finished = false
  private lastSubmittedStatementName: string | undefined

  constructor(ctrl: RawBatchController, submittable?: Submittable) {
    super()
    this.ctrl = ctrl
    this.submittable = submittable
  }

  get stream(): Duplex | undefined {
    return this.ctrl.socket
  }

  /** @internal Access to `RawBatchController` for optimized compat primitives. */
  get rawController(): RawBatchController {
    return this.ctrl
  }

  query(text: string): void {
    this.ctrl.send(this.ctrl.encoder.begin().query(text).flush())
  }

  parse(
    options: { name?: string | undefined; text: string; types?: readonly number[] | undefined },
    _more = false
  ): void {
    const stmtName = options.name ?? ''
    if (stmtName.length > 0) {
      this.submittedNamedStatements[stmtName] = options.text
      this.lastSubmittedStatementName = stmtName
    }
    this.ctrl.send(
      this.ctrl.encoder
        .begin()
        .parse({
          name: stmtName,
          query: options.text,
          types: options.types ?? [],
        })
        .flush()
    )
  }

  bind(
    options: {
      portal?: string | undefined
      statement?: string | undefined
      binary?: boolean | undefined
      values?: readonly unknown[] | undefined
      valueMapper?: ((val: unknown) => unknown) | undefined
    },
    _more = false
  ): void {
    const rawValues = options.values ?? []
    const paramFormats: WireFormat[] = new Array(rawValues.length)
    const encodedValues: Array<Uint8Array | string | null> = new Array(rawValues.length)
    const preferredFormat: WireFormat = options.binary ? 1 : 0
    const mapper = options.valueMapper

    for (let i = 0; i < rawValues.length; i++) {
      const val = mapper !== undefined ? mapper(rawValues[i]) : rawValues[i]
      if (val === null || val === undefined) {
        paramFormats[i] = 0
        encodedValues[i] = null
      } else if (typeof val === 'string') {
        paramFormats[i] = 0
        encodedValues[i] = val
      } else if (val instanceof Uint8Array) {
        paramFormats[i] = preferredFormat === 1 ? 1 : 0
        encodedValues[i] = val
      } else {
        const encoded = this.ctrl.typeRegistry.encodeParameter(val, { preferredFormat: 0 })
        paramFormats[i] = encoded.format
        encodedValues[i] = encoded.value
      }
    }

    this.ctrl.send(
      this.ctrl.encoder
        .begin()
        .bind({
          portal: options.portal ?? '',
          statement: options.statement ?? '',
          paramFormats,
          values: encodedValues,
          resultFormats: options.binary ? [1] : [0],
        })
        .flush()
    )
  }

  describe(options: { type: 'S' | 'P'; name?: string | undefined }, _more = false): void {
    this.ctrl.send(
      this.ctrl.encoder
        .begin()
        .describe(options.type, options.name ?? '')
        .flush()
    )
  }

  execute(
    options: { portal?: string | undefined; rows?: number | undefined } = {},
    _more = false
  ): void {
    this.ctrl.send(
      this.ctrl.encoder
        .begin()
        .execute(options.portal ?? '', options.rows ?? 0)
        .flush()
    )
  }

  close(options: { type: 'S' | 'P'; name?: string | undefined }, _more = false): void {
    this.ctrl.send(
      this.ctrl.encoder
        .begin()
        .close(options.type, options.name ?? '')
        .flush()
    )
  }

  flush(): void {
    this.ctrl.send(this.ctrl.encoder.begin().flushMessage().flush())
  }

  sync(): void {
    this.ctrl.send(this.ctrl.encoder.begin().sync().flush())
  }

  sendCopyFromChunk(chunk: Uint8Array): void {
    this.ctrl.send(this.ctrl.encoder.begin().copyData(chunk).flush())
  }

  endCopyFrom(): void {
    this.ctrl.send(this.ctrl.encoder.begin().copyDone().flush())
  }

  sendCopyFail(msg: string): void {
    this.ctrl.send(this.ctrl.encoder.begin().copyFail(msg).flush())
  }

  end(): void {
    this.finish()
  }

  /** @internal Routes parsed backend messages to both `pg` connection events and `Submittable.handle*` methods. */
  handleBackendMessage(msg: BackendMessage): void {
    switch (msg.kind) {
      case 'ParseComplete': {
        const subName =
          this.lastSubmittedStatementName ??
          (this.submittable as { name?: string | undefined } | undefined)?.name
        if (subName) {
          const submittedSql =
            this.submittedNamedStatements[subName] ??
            (this.submittable as { text?: string | undefined } | undefined)?.text ??
            ''
          this.parsedStatements[subName] = submittedSql
          delete this.submittedNamedStatements[subName]
        }
        this.lastSubmittedStatementName = undefined
        this.emit('parseComplete')
        return
      }
      case 'BindComplete':
        this.emit('bindComplete')
        return
      case 'ParameterDescription':
        this.emit('parameterDescription', { dataTypeIDs: msg.dataTypeIDs })
        return
      case 'RowDescription': {
        this.currentFields = msg.fields
        const payload = {
          name: 'rowDescription',
          fields: msg.fields,
          fieldCount: msg.fields.length,
        }
        this.emit('rowDescription', payload)
        this.submittable?.handleRowDescription?.(payload)
        return
      }
      case 'NoData':
        this.currentFields = []
        this.emit('noData')
        return
      case 'PortalSuspended':
        this.emit('portalSuspended')
        this.submittable?.handlePortalSuspended?.(this)
        return
      case 'CommandComplete': {
        const payload = { name: 'commandComplete', text: msg.text }
        this.emit('commandComplete', payload)
        this.submittable?.handleCommandComplete?.(payload, this)
        return
      }
      case 'EmptyQueryResponse':
        this.emit('emptyQuery')
        this.submittable?.handleEmptyQuery?.(this)
        return
      case 'CloseComplete':
        this.emit('closeComplete')
        return
      case 'CopyInResponse':
        this.emit('copyInResponse', {
          name: 'copyInResponse',
          binary: msg.format === 1,
          columnTypes: msg.columnFormats,
        })
        this.submittable?.handleCopyInResponse?.(this)
        return
      case 'CopyOutResponse':
        this.emit('copyOutResponse', {
          name: 'copyOutResponse',
          binary: msg.format === 1,
          columnTypes: msg.columnFormats,
        })
        return
      case 'CopyBothResponse':
        this.emit('copyBothResponse', {
          name: 'copyBothResponse',
          binary: msg.format === 1,
          columnTypes: msg.columnFormats,
        })
        return
      case 'CopyData': {
        const payload = { name: 'copyData', chunk: Buffer.from(msg.chunk), binary: false }
        this.emit('copyData', payload)
        this.submittable?.handleCopyData?.(payload, this)
        return
      }
      case 'CopyDone':
        this.emit('copyDone')
        return
      case 'NoticeResponse':
        this.emit('notice', msg.notice)
        return
      case 'ErrorResponse': {
        if (this.lastSubmittedStatementName) {
          delete this.submittedNamedStatements[this.lastSubmittedStatementName]
          this.lastSubmittedStatementName = undefined
        }
        this.emit('errorMessage', msg.error)
        dispatchSubmittableError(this.submittable, this, msg.error)
        return
      }
      case 'ReadyForQuery':
        this.emit('readyForQuery', { status: msg.status })
        this.submittable?.handleReadyForQuery?.(this)
        this.finish()
        return
    }
  }

  /** @internal Translates a `BorrowedDataRow` into owned `pg` `dataRow` fields. */
  handleBorrowedDataRow(row: BorrowedDataRow): void {
    const owned = row.toOwned()
    const fields: Array<string | Buffer | null> = new Array(owned.length)
    for (let i = 0; i < owned.length; i++) {
      const bytes = owned[i] ?? null
      if (bytes === null) {
        fields[i] = null
      } else if (this.currentFields[i]?.format === 1) {
        fields[i] = Buffer.from(bytes)
      } else {
        fields[i] = Buffer.from(bytes).toString('utf8')
      }
    }
    const payload = { name: 'dataRow', fields, fieldCount: fields.length }
    this.emit('dataRow', payload)
    this.submittable?.handleDataRow?.(payload)
  }

  finish(): void {
    if (this.finished) {
      return
    }
    this.finished = true
    this.ctrl.finish()
    this.emit('end')
  }
}

/** Submits a `Submittable` onto a `pg-neo` `Connection` through `enqueueRawBatch`. */
export function submitSubmittable(
  conn: RawBatchConnection,
  submittable: Submittable,
  signal?: AbortSignal
): void {
  let wireConn: CompatWireConnection | undefined

  const handler: RawBatchHandler = {
    onStart(ctrl) {
      wireConn = new CompatWireConnection(ctrl, submittable)
      const syncErr = submittable.submit(wireConn)
      if (syncErr instanceof Error) {
        if (typeof submittable.handleError === 'function') {
          submittable.handleError(syncErr, wireConn)
        } else if (wireConn.listenerCount('error') > 0) {
          wireConn.emit('error', syncErr)
        }
        wireConn.finish()
      }
    },
    onMessage(msg) {
      wireConn?.handleBackendMessage(msg)
    },
    onDataRow(row) {
      wireConn?.handleBorrowedDataRow(row)
    },
    onDrain() {
      wireConn?.emit('drain')
    },
    onError(error) {
      if (wireConn !== undefined) {
        dispatchSubmittableError(submittable, wireConn, error)
      }
    },
  }

  conn.enqueueRawBatch(handler, signal)
}

export type QueryCallback<R = Record<string, unknown>> = (
  err: Error | null,
  result: Result<R>
) => void
