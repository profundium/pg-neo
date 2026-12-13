import { describe, expect, it } from 'vitest'
import { PreparedStatementCache } from '../src/prepared-cache.js'

describe('PreparedStatementCache', () => {
  it('promotes on get, evicts LRU, and supports delete/clear', () => {
    const cache = new PreparedStatementCache(2)
    const k1 = PreparedStatementCache.makeKey('SELECT 1', [])
    const k2 = PreparedStatementCache.makeKey('SELECT $1', [23])
    const k3 = PreparedStatementCache.makeKey('SELECT $1', [25], 'named')

    const n1 = cache.nextStatementName()
    const n2 = cache.nextStatementName()
    expect(n1).toMatch(/^_pgn_[0-9a-f]{8}_1$/)
    expect(n2).toMatch(/^_pgn_[0-9a-f]{8}_2$/)

    const otherCache = new PreparedStatementCache(2)
    expect(otherCache.nextStatementName()).not.toBe(n1)

    expect(
      cache.set({
        key: k1,
        name: n1,
        sql: 'SELECT 1',
        paramTypes: [],
        fields: [],
        resultFormats: [0],
      })
    ).toBeUndefined()

    expect(
      cache.set({
        key: k2,
        name: n2,
        sql: 'SELECT $1',
        paramTypes: [23],
        fields: [],
        resultFormats: [0],
      })
    ).toBeUndefined()

    // Promote k1 -> k2 becomes LRU
    expect(cache.get(k1)?.name).toBe(n1)

    const evicted = cache.set({
      key: k3,
      name: 'named',
      sql: 'SELECT $1',
      paramTypes: [25],
      fields: [],
      resultFormats: [0],
    })
    expect(evicted).toBe(n2)
    expect(cache.size).toBe(2)
    expect(cache.get(k2)).toBeUndefined()

    expect(cache.deleteByName('named')).toBe(true)
    expect(cache.deleteByName('missing')).toBe(false)
    expect(cache.size).toBe(1)

    // Re-adding and deleting the MRU entry by name keeps MRU tracking consistent
    expect(
      cache.set({
        key: k3,
        name: 'named2',
        sql: 'SELECT $1',
        paramTypes: [25],
        fields: [],
        resultFormats: [0],
      })
    ).toBeUndefined()
    expect(cache.deleteByName('named2')).toBe(true)
    expect(cache.get(k3)).toBeUndefined()

    // Empty SQL produces a non-empty cache key so truthy/presence checks remain safe
    expect(PreparedStatementCache.makeKey('', []).length).toBeGreaterThan(0)
    expect(PreparedStatementCache.makeKey('', [])).not.toBe(
      PreparedStatementCache.makeKey('', [], 'n')
    )

    cache.clear()
    expect(cache.size).toBe(0)
  })
})
