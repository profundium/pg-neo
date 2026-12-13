import {
  type BackendMessage,
  type DatabaseError,
  type FieldDescription,
  MessageEncoder,
  type TransactionStatus,
} from '@pg-neo/protocol'
import type { TypeRegistry, WireFormat } from '@pg-neo/types'
import type {
  QueryRequest,
  QueryResult,
  RawBatchController,
  RawBatchHandler,
  RowMode,
} from './connection.js'
import { BudgetExceededError, ConnectionError } from './errors.js'
import type { RowDecoder } from './row-decoder.js'
import { parseCommandTag, SQLSTATE } from './wire-helpers.js'

const COPY_STATEMENT_RE = /^\s*copy\b/i
const NOOP_RESOLVE = () => {}
const NOOP_REJECT = () => {}

export interface StepRequest {
  readonly text: string
  readonly hasExplicitText: boolean
  readonly values?: ReadonlyArray<unknown> | undefined
  readonly name?: string | undefined
  readonly types?: ReadonlyArray<number> | undefined
  readonly typeRegistry?: TypeRegistry | undefined
  readonly binary?: boolean | undefined
  readonly prepare?: boolean | undefined
  readonly rowMode?: RowMode | undefined
  readonly signal?: AbortSignal | undefined
  readonly timeoutMs?: number | undefined
  readonly maxRows?: number | undefined
  readonly maxResultBytes?: number | undefined
  readonly onRow?: ((row: unknown) => void) | undefined
  readonly onSimpleResult?: ((result: QueryResult<unknown>) => void) | undefined
}

export interface InternalStep {
  request: StepRequest
  mode: 'simple' | 'describe' | 'extended'
  cacheKey?: string | undefined
  statementName?: string | undefined
  saveToCache?: boolean | undefined
  usedAutoPrepare?: boolean | undefined
  parseComplete?: boolean | undefined
  described?: boolean | undefined
  expectedSyncs: number
  syncsSeen: number
  paramTypes: readonly number[]
  fields: readonly FieldDescription[]
  rowDecoder?: RowDecoder | undefined
  rows: unknown[]
  rowCount: number | null
  command: string
  bytesUsed: number
  seenRowCount: number
  error?: Error | undefined
  pendingResult?: QueryResult<unknown> | undefined
  settledTxStatus?: TransactionStatus | undefined
  completed: boolean
  settled?: boolean | undefined
  resolve: (result: QueryResult<unknown>) => void
  reject: (error: Error) => void
  cleanupAbort?: (() => void) | undefined
}

export interface QueuedBatch {
  kind: 'startup' | 'query' | 'pipeline' | 'raw' | 'sync-barrier'
  steps: InternalStep[]
  currentStepIndex: number
  expectedReadyCount: number
  readyCount: number
  continueOnError: boolean
  cancelSent?: boolean | undefined
  sawCancelError?: boolean | undefined
  pipelineError?: Error | undefined
  payload?: Buffer | undefined
  cleanupAbort?: (() => void) | undefined
  rawHandler?: RawBatchHandler | undefined
  rawController?: RawBatchController | undefined
  rawCleanupAbort?: (() => void) | undefined
  /** No signal, timeout, COPY, or simple query: safe to pipeline behind other queries. */
  pipelinable?: boolean | undefined
}

export function isCopyStatement(sql: string): boolean {
  return COPY_STATEMENT_RE.test(sql)
}

export function toStepRequest<T>(request: QueryRequest<T>): StepRequest {
  const onRow = request.onRow
  const onSimpleResult = request.onSimpleResult
  return {
    text: request.text ?? '',
    hasExplicitText: typeof request.text === 'string',
    values: request.values,
    name: request.name,
    types: request.types,
    typeRegistry: request.typeRegistry,
    binary: request.binary,
    prepare: request.prepare,
    rowMode: request.rowMode,
    signal: request.signal,
    timeoutMs: request.timeoutMs,
    maxRows: request.maxRows,
    maxResultBytes: request.maxResultBytes,
    onRow: onRow ? (row) => onRow(row as T) : undefined,
    onSimpleResult: onSimpleResult ? (res) => onSimpleResult(res as QueryResult<T>) : undefined,
  }
}

export function stringToStepRequest(sql: string, values?: ReadonlyArray<unknown>): StepRequest {
  return {
    text: sql,
    hasExplicitText: true,
    values,
  }
}

export function createInternalStep(
  request: StepRequest,
  mode: InternalStep['mode'],
  cacheKey?: string,
  statementName?: string,
  saveToCache?: boolean,
  paramTypes: readonly number[] = [],
  fields: readonly FieldDescription[] = [],
  usedAutoPrepare?: boolean
): InternalStep {
  return {
    request,
    mode,
    cacheKey,
    statementName,
    saveToCache,
    usedAutoPrepare,
    parseComplete: undefined,
    described: undefined,
    expectedSyncs: 1,
    syncsSeen: 0,
    paramTypes,
    fields,
    rowDecoder: undefined,
    rows: [],
    rowCount: null,
    command: '',
    bytesUsed: 0,
    seenRowCount: 0,
    error: undefined,
    pendingResult: undefined,
    settledTxStatus: undefined,
    completed: false,
    settled: undefined,
    resolve: NOOP_RESOLVE,
    reject: NOOP_REJECT,
  }
}

export function missingQueryCompletion(): ConnectionError {
  return new ConnectionError(
    'CONNECTION_CLOSED',
    'Query did not receive completion before ReadyForQuery',
    { outcome: 'unknown' }
  )
}

export function batchHasConflictingName(batch: QueuedBatch, name: string, text: string): boolean {
  const steps = batch.steps
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!
    if (s.statementName === name && s.request.hasExplicitText && s.request.text !== text) {
      return true
    }
  }
  return false
}

export function settleStepOutcome(step: InternalStep, fallbackErr: Error): void {
  if (step.error !== undefined) {
    step.reject(step.error)
    return
  }
  if (step.pendingResult !== undefined) {
    step.resolve(step.pendingResult)
    return
  }
  step.reject(fallbackErr)
}

export function settleBatchFailure(
  batch: QueuedBatch,
  err: Error,
  mode: 'unsettled' | 'uncompleted' = 'unsettled'
): void {
  batch.cleanupAbort?.()
  batch.cleanupAbort = undefined
  if (batch.kind === 'raw') {
    batch.rawCleanupAbort?.()
    batch.rawCleanupAbort = undefined
    batch.rawHandler?.onError(err)
  }
  const skipCompleted = mode === 'uncompleted'
  for (let i = 0; i < batch.steps.length; i++) {
    const step = batch.steps[i]!
    if (skipCompleted ? step.completed : step.settled) {
      continue
    }
    step.cleanupAbort?.()
    step.error = err
    step.completed = true
    step.settled = true
    step.reject(err)
  }
}

export function failStepInBatch(batch: QueuedBatch, step: InternalStep, err: Error): void {
  step.error = err
  step.completed = true
  step.cleanupAbort?.()
  if (batch.kind === 'pipeline') {
    step.settled = true
    step.reject(err)
  }
}

export function enforceRowBudgets(
  batch: QueuedBatch,
  step: InternalStep,
  payloadByteLength: number,
  defaultMaxRows: number | undefined,
  defaultMaxResultBytes: number | undefined
): boolean {
  step.seenRowCount++
  const maxRows = step.request.maxRows ?? defaultMaxRows
  if (maxRows !== undefined && step.seenRowCount > maxRows) {
    failStepInBatch(
      batch,
      step,
      new BudgetExceededError(
        'MAX_ROWS_EXCEEDED',
        `Query exceeded maxRows limit (${maxRows})`,
        maxRows,
        step.seenRowCount
      )
    )
    return false
  }

  step.bytesUsed += payloadByteLength
  const maxBytes = step.request.maxResultBytes ?? defaultMaxResultBytes
  if (maxBytes !== undefined && step.bytesUsed > maxBytes) {
    failStepInBatch(
      batch,
      step,
      new BudgetExceededError(
        'MAX_RESULT_BYTES_EXCEEDED',
        `Query exceeded maxResultBytes limit (${maxBytes})`,
        maxBytes,
        step.bytesUsed
      )
    )
    return false
  }

  return true
}

export interface BatchMessageHost {
  recordNamedStatement(name: string, text: string): void
  writePacket(packet: Buffer): void
  maybeSavePreparedEntry(step: InternalStep): void
  handleCacheError(step: InternalStep): void
  clearPendingSteps(steps: readonly InternalStep[], startIndex?: number): void
  setTxStatus(status: TransactionStatus): void
  completeReadyForQuery(batch: QueuedBatch): void
}

function resetSimpleStepForNextStatement(step: InternalStep): void {
  step.fields = []
  step.rows = []
  step.rowCount = null
  step.command = ''
  step.seenRowCount = 0
  step.bytesUsed = 0
}

function finishErroredStep(batch: QueuedBatch, step: InternalStep): void {
  if (batch.kind === 'query' && step.mode === 'simple') {
    resetSimpleStepForNextStatement(step)
    return
  }
  step.completed = true
  step.cleanupAbort?.()
  batch.currentStepIndex++
}

function completeStepWithResult(
  batch: QueuedBatch,
  step: InternalStep,
  result: QueryResult<unknown>,
  updateCommandMeta: boolean
): void {
  if (batch.kind === 'query' && step.mode === 'simple') {
    step.request.onSimpleResult?.(result)
    step.pendingResult = result
    resetSimpleStepForNextStatement(step)
    return
  }
  if (updateCommandMeta) {
    step.command = result.command
    step.rowCount = result.rowCount
  }
  step.completed = true
  step.cleanupAbort?.()
  step.pendingResult = result
  batch.currentStepIndex++
}

function handleCommandComplete(
  batch: QueuedBatch,
  step: InternalStep | undefined,
  tagText: string
): void {
  if (!step) return
  if (step.completed) {
    batch.currentStepIndex++
    return
  }
  if (step.error !== undefined) {
    finishErroredStep(batch, step)
    return
  }
  const parsed = parseCommandTag(tagText)
  const rowCount =
    parsed.rowCount !== null
      ? parsed.rowCount
      : step.rowCount === null && step.seenRowCount > 0
        ? step.seenRowCount
        : step.rowCount
  const result: QueryResult<unknown> = {
    command: parsed.command,
    rowCount,
    ...(parsed.oid !== null ? { oid: parsed.oid } : {}),
    fields: step.fields,
    rows: step.rows,
  }
  completeStepWithResult(batch, step, result, true)
}

function handleEmptyQueryComplete(batch: QueuedBatch, step: InternalStep | undefined): void {
  if (!step) return
  if (step.completed) {
    batch.currentStepIndex++
    return
  }
  if (step.error !== undefined) {
    finishErroredStep(batch, step)
    return
  }
  const result: QueryResult<unknown> = {
    command: '',
    rowCount: 0,
    fields: [],
    rows: [],
  }
  completeStepWithResult(batch, step, result, false)
}

function handleBatchErrorResponse(
  host: BatchMessageHost,
  batch: QueuedBatch,
  step: InternalStep | undefined,
  err: DatabaseError
): void {
  if (err.code === SQLSTATE.QUERY_CANCELED) {
    batch.sawCancelError = true
  }
  if (batch.kind === 'sync-barrier') {
    return
  }
  if (step?.saveToCache && step.cacheKey !== undefined) {
    host.handleCacheError(step)
  }
  if (!batch.continueOnError && batch.pipelineError === undefined) {
    batch.pipelineError = err
    // Clear skipped steps before rejecting step 0 so post-catch queries do not hit stale pending entries
    host.clearPendingSteps(batch.steps, batch.currentStepIndex + 1)
  }
  if (step && !step.completed) {
    step.error = err
    step.completed = true
    step.cleanupAbort?.()
  }
  batch.currentStepIndex++
}

function handleBatchReadyForQuery(
  host: BatchMessageHost,
  batch: QueuedBatch,
  step: InternalStep | undefined,
  status: TransactionStatus
): void {
  host.setTxStatus(status)
  if (batch.kind === 'sync-barrier') {
    host.completeReadyForQuery(batch)
    return
  }
  batch.readyCount++

  if (step && batch.kind === 'query' && step.mode === 'simple' && !step.completed) {
    if (step.pendingResult !== undefined || step.error !== undefined) {
      step.completed = true
      step.cleanupAbort?.()
    }
    batch.currentStepIndex++
  }

  // Describe-only pre-flight completes on ReadyForQuery
  if (step && step.mode === 'describe' && !step.completed) {
    step.completed = true
    step.cleanupAbort?.()
    step.pendingResult = {
      command: '',
      rowCount: 0,
      fields: step.fields,
      rows: [],
    }
    batch.currentStepIndex++
  }

  if (batch.readyCount < batch.expectedReadyCount) {
    if (batch.kind === 'pipeline' && batch.continueOnError) {
      const readyStep = batch.steps[batch.readyCount - 1]
      if (readyStep && !readyStep.settled) {
        readyStep.completed = true
        readyStep.settled = true
        readyStep.settledTxStatus = status
        readyStep.cleanupAbort?.()
        settleStepOutcome(readyStep, missingQueryCompletion())
      }
    }
    return
  }

  batch.cleanupAbort?.()
  batch.cleanupAbort = undefined
  host.clearPendingSteps(batch.steps)
  host.completeReadyForQuery(batch)

  const fallbackErr = batch.pipelineError ?? missingQueryCompletion()
  for (let i = 0; i < batch.steps.length; i++) {
    const s = batch.steps[i]!
    if (!s.settled) {
      s.completed = true
      s.settled = true
      s.settledTxStatus = status
      s.cleanupAbort?.()
      settleStepOutcome(s, fallbackErr)
    }
  }
}

export function handleBatchMessage(
  host: BatchMessageHost,
  batch: QueuedBatch,
  msg: BackendMessage
): void {
  const step = batch.steps[batch.currentStepIndex]

  switch (msg.kind) {
    case 'ParseComplete':
      if (step) {
        step.parseComplete = true
        if (step.request.name && step.request.hasExplicitText) {
          host.recordNamedStatement(step.request.name, step.request.text)
        }
      }
      return

    case 'BindComplete':
    case 'CloseComplete':
    case 'DataRow':
    case 'PortalSuspended':
      return

    case 'CopyInResponse': {
      const enc = new MessageEncoder({ slabSize: 128 })
        .begin()
        .copyFail('COPY FROM STDIN is not supported')
      if (step?.mode !== 'simple') {
        enc.sync()
      }
      host.writePacket(enc.flush())
      return
    }

    case 'ParameterDescription':
      if (step) {
        step.paramTypes = msg.dataTypeIDs
      }
      return

    case 'RowDescription':
      if (step && !step.completed) {
        step.described = true
        step.fields = msg.fields
        host.maybeSavePreparedEntry(step)
      }
      return

    case 'NoData':
      if (step && !step.completed) {
        step.described = true
        step.fields = []
        host.maybeSavePreparedEntry(step)
      }
      return

    case 'CommandComplete':
      handleCommandComplete(batch, step, msg.text)
      return

    case 'EmptyQueryResponse':
      handleEmptyQueryComplete(batch, step)
      return

    case 'ErrorResponse':
      handleBatchErrorResponse(host, batch, step, msg.error)
      return

    case 'ReadyForQuery':
      handleBatchReadyForQuery(host, batch, step, msg.status)
      return
  }
}

export function computeInitialParamOidsFromStep(
  stepRequest: StepRequest,
  defaultRegistry: TypeRegistry,
  preferredFormat: WireFormat,
  resolveParamOidsFn: (
    registry: TypeRegistry,
    values: ReadonlyArray<unknown> | undefined,
    preferredFormat: WireFormat,
    explicitTypes?: readonly number[]
  ) => readonly number[]
): readonly number[] {
  const registry = stepRequest.typeRegistry ?? defaultRegistry
  return resolveParamOidsFn(registry, stepRequest.values, preferredFormat, stepRequest.types)
}
