export type ProtocolErrorCode =
  | 'MESSAGE_TOO_LARGE'
  | 'INVALID_MESSAGE_LENGTH'
  | 'UNKNOWN_MESSAGE_TYPE'
  | 'MALFORMED_DATA_ROW'
  | 'TRUNCATED_MESSAGE'
  | 'INVALID_UTF8'
  | 'UNSUPPORTED_ENCODING'

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode
  readonly messageType: number | undefined
  readonly outcome = 'unknown' as const
  readonly safeToRetry = false

  constructor(code: ProtocolErrorCode, message: string, messageType?: number) {
    super(message)
    this.name = 'ProtocolError'
    this.code = code
    this.messageType = messageType
  }
}

export interface DatabaseErrorFields {
  severity?: string
  severityNonLocalized?: string
  code?: string
  detail?: string
  hint?: string
  position?: string
  internalPosition?: string
  internalQuery?: string
  where?: string
  schema?: string
  table?: string
  column?: string
  dataType?: string
  constraint?: string
  file?: string
  line?: string
  routine?: string
}

const TRANSIENT_SQLSTATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '55P03', // lock_not_available
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
])

export class DatabaseError extends Error {
  readonly length: number
  readonly severity: string | undefined
  readonly severityNonLocalized: string | undefined
  readonly code: string | undefined
  readonly detail: string | undefined
  readonly hint: string | undefined
  readonly position: string | undefined
  readonly internalPosition: string | undefined
  readonly internalQuery: string | undefined
  readonly where: string | undefined
  readonly schema: string | undefined
  readonly table: string | undefined
  readonly column: string | undefined
  readonly dataType: string | undefined
  readonly constraint: string | undefined
  readonly file: string | undefined
  readonly line: string | undefined
  readonly routine: string | undefined
  readonly outcome = 'server-error' as const
  readonly safeToRetry: boolean

  constructor(message: string, length: number, fields: DatabaseErrorFields) {
    super(message)
    this.name = 'DatabaseError'
    this.length = length
    this.severity = fields.severity
    this.severityNonLocalized = fields.severityNonLocalized
    this.code = fields.code
    this.detail = fields.detail
    this.hint = fields.hint
    this.position = fields.position
    this.internalPosition = fields.internalPosition
    this.internalQuery = fields.internalQuery
    this.where = fields.where
    this.schema = fields.schema
    this.table = fields.table
    this.column = fields.column
    this.dataType = fields.dataType
    this.constraint = fields.constraint
    this.file = fields.file
    this.line = fields.line
    this.routine = fields.routine
    this.safeToRetry = this.code === '40001' || this.code === '40P01'
  }

  isSerializationFailure(): boolean {
    return this.code === '40001'
  }

  isDeadlock(): boolean {
    return this.code === '40P01'
  }

  isUniqueViolation(): boolean {
    return this.code === '23505'
  }

  isTransient(): boolean {
    if (this.code === undefined) {
      return false
    }
    return TRANSIENT_SQLSTATES.has(this.code) || this.code.startsWith('08')
  }
}
