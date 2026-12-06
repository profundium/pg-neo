import { afterEach, describe, expect, it } from 'vitest'
import { Connection } from '../src/connection.js'
import { DatabaseError, PgNextError, PoolError, QueryAbortedError } from '../src/errors.js'
import { buildBeginSql, runTransactionOnConnection, runTransactionWithRetry } from '../src/tx.js'
import { FakePgServer } from './helpers/fake-pg-server.js'

describe('Transactions (tx, savepoints, retries)', () => {
  const servers: FakePgServer[] = []
  const connections: Connection[] = []

  afterEach(async () => {
    while (connections.length > 0) {
      const c = connections.pop()
      if (c) await c.close()
    }
    while (servers.length > 0) {
      const s = servers.pop()
      if (s) await s.close()
    }
  })

  it('buildBeginSql formats isolation, readOnly, and deferrable options', () => {
    expect(buildBeginSql()).toBe('BEGIN')
    expect(
      buildBeginSql({
        isolationLevel: 'serializable',
        readOnly: true,
        deferrable: true,
      })
    ).toBe('BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY DEFERRABLE')
    expect(
      buildBeginSql({
        isolationLevel: 'repeatable read',
        readOnly: false,
        deferrable: false,
      })
    ).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ READ WRITE NOT DEFERRABLE')
  })

  it('commits on success, rolls back on throw, and supports nested savepoints', async () => {
    const executedSql: string[] = []
    const server = new FakePgServer({
      onQuery: ({ sql }) => {
        executedSql.push(sql)
        if (sql.includes('FAIL_INNER')) {
          return { error: { code: '23505', message: 'duplicate key value' } }
        }
        return { fields: [], rows: [], command: sql.split(' ')[0] ?? 'OK' }
      },
    })
    servers.push(server)
    const port = await server.start()

    const conn = await Connection.connect({ host: '127.0.0.1', port, sslmode: 'disable' })
    connections.push(conn)

    const out = await runTransactionOnConnection(
      conn,
      async (tx) => {
        expect(tx.isNested).toBe(false)
        await tx.query('INSERT INTO items VALUES (1)')

        // Nested savepoint rolls back locally without aborting outer tx
        await expect(
          tx.savepoint(
            async (sp) => {
              expect(sp.isNested).toBe(true)
              await sp.query('FAIL_INNER')
            },
            { name: 'sp_custom' }
          )
        ).rejects.toBeInstanceOf(DatabaseError)

        // Nested savepoint alias tx() succeeds and releases
        const inner = await tx.tx(async (sp2) => {
          await sp2.pipeline(['SELECT 1', 'SELECT 2'])
          return 'ok'
        })
        expect(inner).toBe('ok')
        return 42
      },
      { isolationLevel: 'read committed' }
    )

    expect(out).toBe(42)
    expect(conn.txStatus).toBe('I')
    expect(executedSql).toEqual([
      'BEGIN ISOLATION LEVEL READ COMMITTED',
      'INSERT INTO items VALUES (1)',
      'SAVEPOINT sp_custom',
      'FAIL_INNER',
      'ROLLBACK TO SAVEPOINT sp_custom',
      'SAVEPOINT pg_next_sp_1',
      'SELECT 1',
      'SELECT 2',
      'RELEASE SAVEPOINT pg_next_sp_1',
      'COMMIT',
    ])

    // Invalid savepoint name rejects with TypeError and rolls back outer transaction
    await expect(
      runTransactionOnConnection(conn, async (tx) => {
        await tx.savepoint(async () => 'bad', { name: 'bad; DROP TABLE x' })
      })
    ).rejects.toBeInstanceOf(TypeError)
    expect(conn.txStatus).toBe('I')
    expect(executedSql.at(-1)).toBe('ROLLBACK')
  })

  it('marks Transaction closed after completion', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()
    const conn = await Connection.connect({ host: '127.0.0.1', port, sslmode: 'disable' })
    connections.push(conn)

    let leakedTx: Parameters<Parameters<typeof runTransactionOnConnection>[1]>[0] | undefined
    await runTransactionOnConnection(conn, async (tx) => {
      leakedTx = tx
    })
    await expect(leakedTx!.query('SELECT 1')).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'CLIENT_RELEASED'
    )
  })

  it('retries safeToRetry errors (40001 / 40P01 / not-sent) with hooks and respects AbortSignal', async () => {
    let attempts = 0
    const retryEvents: Array<{ attempt: number; delayMs: number }> = []
    const res = await runTransactionWithRetry(
      async () => {
        attempts++
        if (attempts === 1) {
          throw new DatabaseError('could not serialize access', 40, {
            severity: 'ERROR',
            code: '40001',
          })
        }
        if (attempts === 2) {
          throw new PgNextError('TRANSIENT', 'not sent', 'not-sent', true)
        }
        return 'committed'
      },
      {
        retry: { maxRetries: 3, baseDelayMs: 5, maxDelayMs: 10, jitter: false },
      },
      {
        onRetry: (_err, attempt, delayMs) => retryEvents.push({ attempt, delayMs }),
      }
    )

    expect(res).toBe('committed')
    expect(attempts).toBe(3)
    expect(retryEvents).toEqual([
      { attempt: 1, delayMs: 5 },
      { attempt: 2, delayMs: 10 },
    ])

    // Non-retryable error stops immediately
    let nonRetryCount = 0
    await expect(
      runTransactionWithRetry(
        async () => {
          nonRetryCount++
          throw new DatabaseError('unique violation', 30, { severity: 'ERROR', code: '23505' })
        },
        { retry: 3 }
      )
    ).rejects.toBeInstanceOf(DatabaseError)
    expect(nonRetryCount).toBe(1)

    // AbortSignal cancels retry backoff immediately
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 10)
    await expect(
      runTransactionWithRetry(
        async () => {
          throw new DatabaseError('deadlock', 20, { severity: 'ERROR', code: '40P01' })
        },
        {
          retry: { maxRetries: 2, baseDelayMs: 200, maxDelayMs: 200, jitter: false },
          signal: ac.signal,
        }
      )
    ).rejects.toBeInstanceOf(QueryAbortedError)
  })

  it('rejects with TRANSACTION_ABORTED when tx swallows an error or server rolls back on COMMIT', async () => {
    const executedSql: string[] = []
    let simulateCommitRollback = false
    const server = new FakePgServer({
      onQuery: ({ sql }) => {
        executedSql.push(sql)
        if (sql.includes('FAIL_TX')) {
          return { error: { code: '23505', message: 'duplicate key value' } }
        }
        if (simulateCommitRollback && sql === 'COMMIT') {
          return { fields: [], rows: [], command: 'ROLLBACK' }
        }
        return { fields: [], rows: [], command: sql.split(' ')[0] ?? 'OK' }
      },
    })
    servers.push(server)
    const port = await server.start()

    const conn = await Connection.connect({ host: '127.0.0.1', port, sslmode: 'disable' })
    connections.push(conn)

    // Case 1: callback swallows query error leaving connection in txStatus 'E'
    await expect(
      runTransactionOnConnection(conn, async (tx) => {
        try {
          await tx.query('FAIL_TX')
        } catch {
          // Swallowed inside tx callback
        }
        return 'swallowed'
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PgNextError && err.code === 'TRANSACTION_ABORTED'
    )
    expect(conn.txStatus).toBe('I')
    expect(executedSql).toEqual(['BEGIN', 'FAIL_TX', 'COMMIT'])

    // Case 2: server returns ROLLBACK command in response to COMMIT (txStatus is already 'I')
    executedSql.length = 0
    simulateCommitRollback = true
    await expect(
      runTransactionOnConnection(conn, async (tx) => {
        await tx.query('SELECT 1')
        return 'ok'
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PgNextError && err.code === 'TRANSACTION_ABORTED'
    )
    expect(conn.txStatus).toBe('I')
    expect(executedSql).toEqual(['BEGIN', 'SELECT 1', 'COMMIT'])
  })
})
