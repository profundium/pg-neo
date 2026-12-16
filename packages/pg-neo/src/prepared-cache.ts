import { randomBytes } from 'node:crypto'
import type { FieldDescription } from '@pg-neo/protocol'
import type { WireFormat } from '@pg-neo/types'
import type { RowDecoder } from './row-decoder.js'

/** Format-specific cached payload and decoder view for a prepared statement. */
export interface PreparedFormatView {
  readonly fields: readonly FieldDescription[]
  readonly resultFormats: readonly WireFormat[]
  zeroParamPayload?: Buffer | undefined
  rowDecoder?: RowDecoder | undefined
}

/** Cached server-side prepared statement metadata. */
export interface PreparedStatementEntry {
  key: string
  name: string
  sql: string
  paramTypes: readonly number[]
  fields: readonly FieldDescription[]
  resultFormats: readonly WireFormat[]
  pending?: boolean | undefined
  pipelinableSql?: boolean | undefined
  textView?: PreparedFormatView | undefined
  binaryView?: PreparedFormatView | undefined
  /** @deprecated Superseded by `textView` / `binaryView`. */
  zeroParamPayload?: Buffer | undefined
  /** @deprecated Superseded by `textView` / `binaryView`. */
  rowDecoder?: RowDecoder | undefined
}

/**
 * Bounded O(1) LRU cache mapping normalized statement keys (`name|sql|paramOids`)
 * to server-side prepared statement metadata.
 */
export class PreparedStatementCache {
  readonly max: number
  private readonly entries = new Map<string, PreparedStatementEntry>()
  private readonly prefix = `_pgn_${randomBytes(4).toString('hex')}_`
  private counter = 0
  private mostRecentKey: string | undefined

  constructor(max = 256) {
    this.max = Math.max(0, max)
  }

  get size(): number {
    return this.entries.size
  }

  /** Generates a unique cache-scoped statement name. */
  nextStatementName(): string {
    this.counter++
    return `${this.prefix}${this.counter}`
  }

  /** Builds a canonical cache key from optional user statement name, SQL, and parameter OIDs. */
  static makeKey(sql: string, paramOids: readonly number[], explicitName?: string): string {
    // Key the common unnamed, untyped query by its SQL string directly to reuse V8's cached string
    // hash; non-empty SQL not starting with NUL never collides with NUL-prefixed composed keys.
    if (!explicitName && paramOids.length === 0 && sql.length > 0 && sql.charCodeAt(0) !== 0) {
      return sql
    }
    return `\u0000${explicitName ?? ''}\u0000${sql}\u0000${paramOids.join(',')}`
  }

  /** Looks up an entry and promotes it to most-recently-used. */
  get(key: string): PreparedStatementEntry | undefined {
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    if (key !== this.mostRecentKey) {
      this.entries.delete(key)
      this.entries.set(key, entry)
      this.mostRecentKey = key
    }
    return entry
  }

  /** Looks up an entry by PostgreSQL prepared statement name and promotes it to MRU. */
  getByName(name: string): PreparedStatementEntry | undefined {
    for (const [key, entry] of this.entries) {
      if (entry.name === name) {
        return this.get(key)
      }
    }
    return undefined
  }

  /** Inserts/promotes an entry and returns any evicted statement name for `Close('S')`. */
  set(entry: PreparedStatementEntry): string | undefined {
    if (this.max === 0) return undefined

    if (this.entries.has(entry.key)) {
      this.entries.delete(entry.key)
      this.entries.set(entry.key, entry)
      this.mostRecentKey = entry.key
      return undefined
    }

    let evictedName: string | undefined
    if (this.entries.size >= this.max) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey !== undefined) {
        evictedName = this.entries.get(oldestKey)?.name
        this.entries.delete(oldestKey)
      }
    }

    this.entries.set(entry.key, entry)
    this.mostRecentKey = entry.key
    return evictedName
  }

  /** Deletes an entry by cache key. */
  delete(key: string): boolean {
    if (this.mostRecentKey === key) this.mostRecentKey = undefined
    return this.entries.delete(key)
  }

  /** Deletes an entry by PostgreSQL prepared statement name. */
  deleteByName(name: string): boolean {
    for (const [key, entry] of this.entries) {
      if (entry.name === name) {
        return this.delete(key)
      }
    }
    return false
  }

  /** Clears all cached entries. */
  clear(): void {
    this.entries.clear()
    this.mostRecentKey = undefined
  }
}
