import { decodeTextArray, OID } from '@pg-neo/types'
import { registerParseInputDatesAsUtcGetter, types } from './types.js'

export interface PgDefaults {
  host: string
  user: string | undefined
  database: string | undefined
  password: string | undefined
  port: number
  rows: number
  binary: boolean
  poolSize: number
  poolIdleTimeout: number
  reapIntervalMillis: number
  poolLog: boolean
  client_encoding: string
  ssl: boolean | Record<string, unknown>
  application_name: string | undefined
  fallback_application_name: string | undefined
  parseInputDatesAsUTC: boolean
  statement_timeout: number | false
  lock_timeout: number | false
  idle_in_transaction_session_timeout: number | false
  query_timeout: number | false
  connectionTimeoutMillis: number
  parseInt8: boolean
}

let parseInt8Enabled = false

/** Global mutable `pg.defaults` configuration object compatible with `node-postgres` v8. */
export const defaults: PgDefaults = {
  host: 'localhost',
  user: process.env.PGUSER ?? process.env.USER,
  database: process.env.PGDATABASE,
  password: process.env.PGPASSWORD,
  port: Number.parseInt(process.env.PGPORT ?? '5432', 10),
  rows: 0,
  binary: false,
  poolSize: 10,
  poolIdleTimeout: 30000,
  reapIntervalMillis: 1000,
  poolLog: false,
  client_encoding: '',
  ssl: false,
  application_name: undefined,
  fallback_application_name: undefined,
  parseInputDatesAsUTC: false,
  statement_timeout: false,
  lock_timeout: false,
  idle_in_transaction_session_timeout: false,
  query_timeout: false,
  connectionTimeoutMillis: 0,

  get parseInt8(): boolean {
    return parseInt8Enabled
  },
  set parseInt8(value: boolean) {
    parseInt8Enabled = Boolean(value)
    if (parseInt8Enabled) {
      types.setTypeParser(OID.INT8, (val: string) => Number.parseInt(val, 10))
      types.setTypeParser(OID.INT8_ARRAY, (val: string) =>
        decodeTextArray(val, (item) => Number.parseInt(item, 10))
      )
    } else {
      types.setTypeParser(OID.INT8, (val: string) => val)
      types.setTypeParser(OID.INT8_ARRAY, (val: string) => decodeTextArray(val, (item) => item))
    }
  },
}

registerParseInputDatesAsUtcGetter(() => defaults.parseInputDatesAsUTC)
