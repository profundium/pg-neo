import { formatDateText } from '@pg-neo/types'
import { DatabaseError, escapeIdentifier, escapeLiteral } from 'pg-neo'
import { Client } from './client.js'
import { Cursor } from './cursor.js'
import { defaults } from './defaults.js'
import { Pool } from './pool.js'
import { Query } from './query.js'
import { Result } from './result.js'
import { QueryStream } from './stream.js'
import { TypeOverrides, types } from './types.js'

export {
  Client,
  type ClientConfig,
  type CompatQueryCallback,
  type Notification,
  type QueryArrayConfig,
  type QueryConfig,
} from './client.js'
export {
  Cursor,
  type CursorCallback,
  type CursorCloseCallback,
  type CursorConfig,
} from './cursor.js'
export { defaults, type PgDefaults } from './defaults.js'
export { Pool, type PoolClient, type PoolConfig } from './pool.js'
export { Query } from './query.js'
export { type CompatFieldDef, Result, toCompatResult } from './result.js'
export { QueryStream, type QueryStreamConfig } from './stream.js'
export {
  type CompatQueryConfig,
  CompatWireConnection,
  type QueryCallback,
  type Submittable,
  submitSubmittable,
} from './submittable.js'
export {
  arrayParser,
  buildCompatTypeRegistry,
  builtins,
  type CustomTypesConfig,
  PostgresInterval,
  parsePostgresInterval,
  resetGlobalTypeParsers,
  type TypeFormat,
  TypeOverrides,
  type TypeParser,
  types,
} from './types.js'
export { DatabaseError, escapeIdentifier, escapeLiteral }

export const native = null

function prepareValue(val: unknown): string | null {
  if (val === null || val === undefined) {
    return null
  }
  if (val instanceof Date) {
    return formatDateText(val, defaults.parseInputDatesAsUTC)
  }
  if (val instanceof Uint8Array) {
    return `\\x${Buffer.from(val).toString('hex')}`
  }
  if (typeof val === 'object') {
    return JSON.stringify(val)
  }
  return String(val)
}

export const utils = {
  escapeIdentifier,
  escapeLiteral,
  prepareValue,
}

const pg = {
  Client,
  Pool,
  Query,
  Result,
  Cursor,
  QueryStream,
  DatabaseError,
  types,
  TypeOverrides,
  defaults,
  escapeIdentifier,
  escapeLiteral,
  utils,
  native,
}

export default pg
