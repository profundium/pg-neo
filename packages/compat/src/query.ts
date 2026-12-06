import { EventEmitter } from 'node:events'
import { DatabaseError, type FieldDescription } from '@pg-neo/protocol'
import { resolveParamOids, type WireFormat } from '@pg-neo/types'
import { Result } from './result.js'
import type {
  CompatQueryConfig,
  CompatWireConnection,
  QueryCallback,
  Submittable,
} from './submittable.js'
import { buildCompatTypeRegistry, type CustomTypesConfig, type TypeOverrides } from './types.js'
import { decodeCompatRow } from './utils.js'

/** `pg` v8 compatible `Query` class implementing `Submittable` and EventEmitter streaming. */
export class Query<R = Record<string, unknown>> extends EventEmitter implements Submittable {
  text: string
  values: readonly unknown[] | undefined
  name: string | undefined
  rowMode: 'array' | undefined
  binary: boolean | undefined
  types: CustomTypesConfig | TypeOverrides | undefined
  callback: QueryCallback<R> | undefined

  private hasExplicitText: boolean
  private result: Result<R>
  private fieldDescriptions: readonly FieldDescription[] = []
  private pendingError: Error | undefined
  private completed = false

  constructor(
    textOrConfig?: string | CompatQueryConfig,
    valuesOrCallback?: readonly unknown[] | QueryCallback<R>,
    callback?: QueryCallback<R>
  ) {
    super()

    if (typeof textOrConfig === 'string') {
      this.text = textOrConfig
      this.hasExplicitText = true
      if (typeof valuesOrCallback === 'function') {
        this.callback = valuesOrCallback
      } else {
        this.values = valuesOrCallback
        this.callback = callback
      }
    } else if (textOrConfig !== undefined) {
      this.hasExplicitText = typeof textOrConfig.text === 'string'
      this.text = textOrConfig.text ?? ''
      this.values = textOrConfig.values
      this.name = textOrConfig.name
      this.rowMode = textOrConfig.rowMode
      this.binary = textOrConfig.binary
      this.types = textOrConfig.types
      this.callback = typeof valuesOrCallback === 'function' ? valuesOrCallback : callback
    } else {
      this.hasExplicitText = false
      this.text = ''
    }

    this.result = new Result<R>(this.rowMode === 'array')
  }

  submit(connection: CompatWireConnection): void {
    const registry = buildCompatTypeRegistry(this.types)
    const rowMode = this.rowMode
    const isExtended =
      (this.values !== undefined && this.values.length > 0) ||
      this.name !== undefined ||
      this.binary === true

    const onRowDescription = (msg: { fields: readonly FieldDescription[] }) => {
      this.fieldDescriptions = msg.fields
      this.result.addFields(msg.fields)
    }

    const onDataRow = (msg: { fields: readonly (string | Buffer | null)[] }) => {
      const row = decodeCompatRow<R>({
        fields: this.fieldDescriptions,
        rawFields: msg.fields,
        registry,
        rowMode,
      })
      this.result.addRow(row)
      this.emit('row', row, this.result)
    }

    const onCommandComplete = (msg: { text: string }) => {
      this.result.addCommandComplete(msg.text)
    }

    const onEmptyQuery = () => {
      this.result.command = null
      this.result.rowCount = null
    }

    const onError = (err: Error) => {
      this.pendingError = err
      if (!(err instanceof DatabaseError)) {
        finalize(err)
      }
    }

    const onReadyForQuery = () => {
      finalize(this.pendingError)
    }

    const cleanup = () => {
      connection.off('rowDescription', onRowDescription)
      connection.off('dataRow', onDataRow)
      connection.off('commandComplete', onCommandComplete)
      connection.off('emptyQuery', onEmptyQuery)
      connection.off('error', onError)
      connection.off('readyForQuery', onReadyForQuery)
    }

    const finalize = (err?: Error) => {
      if (this.completed) {
        return
      }
      this.completed = true
      cleanup()
      if (err !== undefined) {
        if (this.callback !== undefined) {
          this.callback(err, undefined as unknown as Result<R>)
        }
        if (this.listenerCount('error') > 0 || this.callback === undefined) {
          this.emit('error', err)
        }
        return
      }
      if (this.callback !== undefined) {
        this.callback(null, this.result)
      }
      this.emit('end', this.result)
    }

    connection.on('rowDescription', onRowDescription)
    connection.on('dataRow', onDataRow)
    connection.on('commandComplete', onCommandComplete)
    connection.on('emptyQuery', onEmptyQuery)
    connection.on('error', onError)
    connection.on('readyForQuery', onReadyForQuery)

    if (!isExtended) {
      connection.query(this.text)
      return
    }

    const ctrl = connection.rawController
    const binaryMode = this.binary ?? false
    const preferredFormat: WireFormat = binaryMode ? 1 : 0
    const values = this.values ?? []
    const paramOids = resolveParamOids(registry, values, preferredFormat)

    if (this.name) {
      const existing = ctrl.preparedCache.getByName(this.name)
      if (existing && this.hasExplicitText && existing.sql !== '' && existing.sql !== this.text) {
        finalize(
          new Error(
            `Prepared statements must be unique - '${this.name}' was used for a different statement`
          )
        )
        connection.finish()
        return
      }
    }

    const cachedByName = this.name ? ctrl.preparedCache.getByName(this.name) : undefined
    const cachedParamTypes =
      cachedByName && !cachedByName.pending ? cachedByName.paramTypes : undefined

    const paramFormats: WireFormat[] = new Array(values.length)
    const encodedValues: Array<Uint8Array | string | null> = new Array(values.length)

    for (let i = 0; i < values.length; i++) {
      const knownOid = cachedParamTypes?.[i]
      const encoded = registry.encodeParameter(values[i], {
        preferredFormat: binaryMode && knownOid !== undefined && knownOid !== 0 ? 1 : 0,
        paramTypeOid: knownOid !== undefined && knownOid !== 0 ? knownOid : undefined,
      })
      paramFormats[i] = encoded.format
      encodedValues[i] = encoded.value
    }

    const enc = ctrl.encoder.begin()
    if (!this.hasExplicitText && this.name) {
      if (cachedByName === undefined) {
        enc.describe('S', this.name)
      }
    } else if (cachedByName === undefined) {
      enc.parse({ name: this.name ?? '', query: this.text, types: paramOids })
    }
    const bytes = enc
      .bind({
        portal: '',
        statement: this.name ?? '',
        paramFormats,
        values: encodedValues,
        resultFormats: binaryMode ? [1] : [0],
      })
      .describe('P', '')
      .execute('', 0)
      .sync()
      .flush()
    ctrl.send(bytes)
  }
}
