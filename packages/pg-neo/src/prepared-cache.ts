import { randomBytes } from 'node:crypto'
import type { FieldDescription } from '@pg-neo/protocol'
import type { WireFormat } from '@pg-neo/types'

/** Cached server-side prepared statement metadata. */
export interface PreparedStatementEntry {
  key: string
  name: string
  sql: string
  paramTypes: readonly number[]
  fields: readonly FieldDescription[]
  resultFormats: readonly WireFormat[]
  pending?: boolean | undefined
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
    const oidKey = paramOids.length === 0 ? '' : paramOids.join(',')
    return `${explicitName ?? ''}\u0000${sql}\u0000${oidKey}`
  }

  /** Looks up an entry and promotes it to most-recently-used. */
  get(key: string): PreparedStatementEntry | undefined {
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry
  }

  /** Looks up an entry by PostgreSQL prepared statement name and promotes it to MRU. */
  getByName(name: string): PreparedStatementEntry | undefined {
    for (const [key, entry] of this.entries) {
      if (entry.name === name) {
        this.entries.delete(key)
        this.entries.set(key, entry)
        return entry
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
    return evictedName
  }

  /** Deletes an entry by cache key. */
  delete(key: string): boolean {
    return this.entries.delete(key)
  }

  /** Deletes an entry by PostgreSQL prepared statement name. */
  deleteByName(name: string): boolean {
    for (const [key, entry] of this.entries) {
      if (entry.name === name) {
        return this.entries.delete(key)
      }
    }
    return false
  }

  /** Clears all cached entries. */
  clear(): void {
    this.entries.clear()
  }
}
