import net from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseError, PoolError, QueryAbortedError } from '../src/errors.js'
import { Pool } from '../src/pool-impl.js'
import { FakePgServer } from './helpers/fake-pg-server.js'

describe('Pool', () => {
  const servers: FakePgServer[] = []
  const pools: Pool[] = []

  afterEach(async () => {
    while (pools.length > 0) {
      const p = pools.pop()
      if (p) await p.end()
    }
    while (servers.length > 0) {
      const s = servers.pop()
      if (s) await s.close()
    }
  })

  it('validates min/max configuration', () => {
    expect(() => new Pool({ max: 0 })).toThrow(RangeError)
    expect(() => new Pool({ max: 2, min: -1 })).toThrow(RangeError)
    expect(() => new Pool({ max: 2, min: 3 })).toThrow(RangeError)
  })

  it('maintains real min warm pool and replenishes after dropped connections', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    const pool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable', min: 2, max: 4 })
    pools.push(pool)

    // Wait for initial min warmup
    await vi.waitFor(() => {
      expect(pool.totalCount).toBe(2)
      expect(pool.idleCount).toBe(2)
    })

    server.dropConnections()
    await vi.waitFor(() => {
      expect(pool.totalCount).toBe(2)
      expect(server.totalConnections).toBeGreaterThanOrEqual(4)
    })
  })

  it('supports LIFO and FIFO idle strategies', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    const lifoPool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable', idleStrategy: 'lifo' })
    pools.push(lifoPool)
    const c1 = await lifoPool.connect()
    const c2 = await lifoPool.connect()
    const conn1 = c1.connection
    const conn2 = c2.connection
    c1.release()
    c2.release()

    const lifoNext = await lifoPool.connect()
    expect(lifoNext.connection).toBe(conn2)
    lifoNext.release()

    const fifoPool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable', idleStrategy: 'fifo' })
    pools.push(fifoPool)
    const f1 = await fifoPool.connect()
    const f2 = await fifoPool.connect()
    const fConn1 = f1.connection
    f1.release()
    f2.release()

    const fifoNext = await fifoPool.connect()
    expect(fifoNext.connection).toBe(fConn1)
    expect(fifoNext.connection).not.toBe(conn1)
    fifoNext.release()
  })

  it('performs direct handoff under contention and handles wait timeouts, aborts, and queue limits', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    const pool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      acquireTimeoutMs: 60,
      maxWaitingClients: 2,
    })
    pools.push(pool)

    const held = await pool.connect()
    const heldConn = held.connection

    // Waiter 1 will receive direct handoff
    const w1 = pool.connect()
    // Waiter 2 will be aborted via AbortSignal
    const ac = new AbortController()
    const w2 = pool.connect(ac.signal)
    // Waiter 3 exceeds maxWaitingClients (2)
    await expect(pool.connect()).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'POOL_EXHAUSTED'
    )

    ac.abort()
    await expect(w2).rejects.toBeInstanceOf(QueryAbortedError)

    expect(pool.waitingCount).toBe(1)
    held.release()
    const handedOff = await w1
    expect(handedOff.connection).toBe(heldConn)
    expect(server.totalConnections).toBe(1)

    // Still held -> next waiter hits ACQUIRE_TIMEOUT
    await expect(pool.connect()).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'ACQUIRE_TIMEOUT'
    )

    handedOff.release()
  })

  it('guards dirty transactions on release via rollback or destroy policy', async () => {
    let rollbacks = 0
    const server = new FakePgServer({
      onQuery: ({ sql }) => {
        if (sql === 'ROLLBACK') rollbacks++
        if (sql === 'BOOM') return { error: { code: '22012', message: 'division by zero' } }
        return { fields: [], rows: [], command: sql }
      },
    })
    servers.push(server)
    const port = await server.start()

    const dirtyEvents: string[] = []
    const rollbackPool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      dirtyTransactionPolicy: 'rollback',
      hooks: {
        onDirtyTransaction: (_conn, status) => dirtyEvents.push(status),
      },
    })
    pools.push(rollbackPool)

    const c1 = await rollbackPool.connect()
    await c1.query('BEGIN')
    await expect(c1.query('BOOM')).rejects.toBeInstanceOf(DatabaseError)
    expect(c1.connection.txStatus).toBe('E')
    c1.release()

    const c2 = await rollbackPool.connect()
    expect(c2.connection).toBe(c1.connection)
    expect(c2.connection.txStatus).toBe('I')
    expect(dirtyEvents).toEqual(['E'])
    expect(rollbacks).toBe(1)
    c2.release()

    // Destroy policy replaces dirty connection cleanly
    const destroyPool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      dirtyTransactionPolicy: 'destroy',
    })
    pools.push(destroyPool)
    const d1 = await destroyPool.connect()
    const d1Conn = d1.connection
    await d1.query('BEGIN')
    d1.release()

    await new Promise((r) => setTimeout(r, 20))
    const d2 = await destroyPool.connect()
    expect(d2.connection).not.toBe(d1Conn)
    expect(d2.connection.txStatus).toBe('I')
    d2.release()
  })

  it('retires expired maxLifetimeMs connections and checks health periodically & on borrow', async () => {
    let failHealth = false
    const healthFailures: string[] = []
    const server = new FakePgServer({
      onQuery: ({ sql }) => {
        if (failHealth && sql === 'SELECT 1') {
          return { error: { code: '57P01', message: 'shutting down' } }
        }
        return { fields: [], rows: [], command: 'SELECT 1' }
      },
    })
    servers.push(server)
    const port = await server.start()

    const lifetimePool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      maxLifetimeMs: 40,
      maxLifetimeJitter: 0,
      testOnBorrow: true,
    })
    pools.push(lifetimePool)

    const c1 = await lifetimePool.connect()
    const firstConn = c1.connection
    c1.release()

    await new Promise((r) => setTimeout(r, 60))
    const c2 = await lifetimePool.connect()
    expect(c2.connection).not.toBe(firstConn)
    c2.release()

    // Periodic healthCheck evicts failing idle connection
    const hcPool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      healthCheckIntervalMs: 30,
      hooks: {
        onHealthCheckFail: (err) => healthFailures.push(err.message),
      },
    })
    pools.push(hcPool)
    const h1 = await hcPool.connect()
    h1.release()
    failHealth = true
    await new Promise((r) => setTimeout(r, 90))
    expect(healthFailures.length).toBeGreaterThanOrEqual(1)
    expect(hcPool.totalCount).toBe(0)
  })

  it('evicts idle connections after idleTimeoutMs while preserving min', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    const pool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      min: 1,
      max: 3,
      idleTimeoutMs: 40,
    })
    pools.push(pool)

    const c1 = await pool.connect()
    const c2 = await pool.connect()
    c1.release()
    c2.release()
    expect(pool.totalCount).toBe(2)

    await new Promise((r) => setTimeout(r, 90))
    expect(pool.totalCount).toBe(1)
  })

  it('supports pool.query, pool.pipeline, pool.tx with retries, asyncDispose, and clean shutdown', async () => {
    let attempts = 0
    const server = new FakePgServer({
      onQuery: ({ sql }) => {
        if (sql.includes('RETRY_ME')) {
          attempts++
          if (attempts === 1) {
            return { error: { code: '40001', message: 'serialization_failure' } }
          }
        }
        return { fields: [], rows: [], command: sql }
      },
    })
    servers.push(server)
    const port = await server.start()

    await using pool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable' })

    const q = await pool.query('SELECT 1')
    expect(q.command).toBe('SELECT')
    expect(q.rowCount).toBe(1)

    const pipe = await pool.pipeline(['SELECT 1', 'SELECT 2'])
    expect(pipe).toHaveLength(2)

    const txRes = await pool.tx(
      async (tx) => {
        await tx.query('RETRY_ME')
        return 'ok'
      },
      { retry: { maxRetries: 2, baseDelayMs: 1, jitter: false } }
    )
    expect(txRes).toBe('ok')
    expect(attempts).toBe(2)

    {
      await using scopedClient = await pool.connect()
      expect(pool.stats().active).toBe(1)
      expect(pool.waitingCount).toBe(0)
      await scopedClient.tx(async (tx) => tx.query('SELECT 1'))
    }

    const c = await pool.connect()
    expect(c.released).toBe(false)
    c.release()
    c.release()
    expect(c.released).toBe(true)
    await expect(c.query('SELECT 1')).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'CLIENT_RELEASED'
    )

    const pipeFail = await pool.pipeline(['SELECT 1', 'SELECT 2'], { continueOnError: true })
    expect(pipeFail).toHaveLength(2)

    const stats = pool.stats()
    expect(stats.acquiredTotal).toBeGreaterThanOrEqual(5)
    expect(stats.releasedTotal).toBeGreaterThanOrEqual(5)
    expect(stats.closed).toBe(false)

    const secondPool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable' })
    await secondPool.query('SELECT 1')
    await secondPool.close()
    expect(secondPool.stats().closed).toBe(true)

    await pool.end()
    await expect(pool.connect()).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'POOL_CLOSED'
    )
  })

  it('wakes queued waiters immediately when a connection attempt fails at max capacity', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const targetPort = await server.start()

    let accepted = 0
    const proxySockets = new Set<net.Socket>()
    const proxy = net.createServer((clientSock) => {
      accepted++
      proxySockets.add(clientSock)
      clientSock.once('close', () => proxySockets.delete(clientSock))
      if (accepted === 1) {
        setTimeout(() => clientSock.destroy(), 15)
        return
      }
      const upstream = net.connect(targetPort, '127.0.0.1')
      proxySockets.add(upstream)
      upstream.once('close', () => proxySockets.delete(upstream))
      clientSock.pipe(upstream)
      upstream.pipe(clientSock)
      clientSock.on('error', () => upstream.destroy())
      upstream.on('error', () => clientSock.destroy())
    })
    await new Promise<void>((resolve, reject) => {
      proxy.once('error', reject)
      proxy.listen(0, '127.0.0.1', () => resolve())
    })
    const proxyPort = (proxy.address() as net.AddressInfo).port

    const pool = new Pool({
      host: '127.0.0.1',
      port: proxyPort,
      sslmode: 'disable',
      max: 1,
      acquireTimeoutMs: 3000,
    })
    pools.push(pool)

    try {
      const started = Date.now()
      const p1 = pool.connect()
      const p2 = pool.connect()

      const [r1, r2] = await Promise.allSettled([p1, p2])
      const elapsed = Date.now() - started

      expect(r1.status).toBe('rejected')
      expect(r2.status).toBe('fulfilled')
      expect(elapsed).toBeLessThan(1000)

      if (r2.status === 'fulfilled') {
        await expect(r2.value.query('SELECT 1')).resolves.toMatchObject({ command: 'SELECT' })
        r2.value.release()
      }
    } finally {
      await pool.end()
      for (const s of proxySockets) s.destroy()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    }
  })

  it('reuses healthy connections after query timeout/abort instead of destroying them during cancel drain', async () => {
    const server = new FakePgServer({
      onQuery: ({ sql }) => {
        if (sql.includes('SLOW')) {
          return { fields: [], rows: [], command: 'SELECT 1', delayMs: 400 }
        }
        return { fields: [], rows: [], command: sql }
      },
    })
    servers.push(server)
    const port = await server.start()

    const pool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable', max: 1 })
    pools.push(pool)

    // Warm up single connection
    await pool.query('SELECT 1')
    expect(pool.stats().createdTotal).toBe(1)

    // Trigger query timeout -> client releases while cancel drains
    await expect(pool.query({ text: 'SELECT SLOW', timeoutMs: 25 })).rejects.toSatisfy(
      (err: unknown) => err instanceof QueryAbortedError && err.code === 'QUERY_TIMEOUT'
    )

    // Subsequent query should reuse the exact same connection once cancel drains
    const afterTimeout = await pool.query('SELECT 2')
    expect(afterTimeout.command).toBe('SELECT')
    expect(pool.stats().createdTotal).toBe(1)
    expect(pool.stats().destroyedTotal).toBe(0)
    expect(server.totalConnections).toBe(1 + server.cancelRequests.length)

    // Trigger AbortSignal cancellation
    const ac = new AbortController()
    const abortTimer = setTimeout(() => ac.abort(), 25)
    try {
      await expect(pool.query({ text: 'SELECT SLOW', signal: ac.signal })).rejects.toSatisfy(
        (err: unknown) => err instanceof QueryAbortedError && err.code === 'QUERY_ABORTED'
      )
    } finally {
      clearTimeout(abortTimer)
    }

    const afterAbort = await pool.query('SELECT 3')
    expect(afterAbort.command).toBe('SELECT')
    expect(pool.stats().createdTotal).toBe(1)
    expect(pool.stats().destroyedTotal).toBe(0)
    expect(server.cancelRequests.length).toBeGreaterThanOrEqual(2)
    expect(server.totalConnections).toBe(1 + server.cancelRequests.length)

    // Timed-out query inside explicit BEGIN leaves txStatus 'E' -> rolls back & still reuses connection
    const txClient = await pool.connect()
    try {
      await txClient.query('BEGIN')
      await expect(txClient.query({ text: 'SELECT SLOW', timeoutMs: 25 })).rejects.toBeInstanceOf(
        QueryAbortedError
      )
    } finally {
      txClient.release()
    }

    await pool.query('SELECT 4')
    expect(pool.stats().createdTotal).toBe(1)
    expect(pool.stats().destroyedTotal).toBe(0)
    expect(pool.stats().dirtyTransactionsTotal).toBe(1)
    expect(server.totalConnections).toBe(1 + server.cancelRequests.length)

    // pool.end() resolves immediately even if a connection is mid-drain
    const slowClient = await pool.connect()
    await expect(slowClient.query({ text: 'SELECT SLOW', timeoutMs: 20 })).rejects.toBeInstanceOf(
      QueryAbortedError
    )
    slowClient.release()
    const endStart = Date.now()
    await pool.end()
    expect(Date.now() - endStart).toBeLessThan(500)
  })

  describe('opt-in shared query lanes (multiplexQueries)', () => {
    const field = {
      name: 'v',
      tableID: 0,
      columnID: 1,
      dataTypeID: 23,
      dataTypeSize: 4,
      dataTypeModifier: -1,
      format: 0 as const,
    }

    async function startBusyPool(
      options: {
        multiplexQueries?: boolean
        max?: number
        maxQueueDepth?: number
        queryTimeoutMs?: number
      } = {}
    ) {
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const executedSql: string[] = []
      const executedParams: Array<string | null> = []
      const server = new FakePgServer({
        onDescribe: () => ({ fields: [field] }),
        onQuery: async ({ sql, params }) => {
          executedSql.push(sql)
          executedParams.push(params[0] ? Buffer.from(params[0]).toString('utf8') : null)
          if (sql === 'SELECT held') await held
          return {
            fields: [field],
            rows: [['7']],
            command: sql === 'BEGIN' ? 'BEGIN' : sql.startsWith('SET') ? 'SET' : 'SELECT 1',
          }
        },
      })
      servers.push(server)
      const port = await server.start()
      const pool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable', max: 1, ...options })
      const first = pool.query('SELECT held')
      await vi.waitFor(() => expect(executedSql).toContain('SELECT held'))
      return {
        server,
        pool,
        first,
        release,
        executedSql,
        executedParams,
      }
    }

    it('defaults multiplexQueries to false so queries wait for an exclusive client at capacity', async () => {
      const { pool, first, release } = await startBusyPool()
      pools.push(pool)

      const second = pool.query('SELECT ok')
      expect(pool.waitingCount).toBe(1)

      release()
      await expect(Promise.all([first, second])).resolves.toHaveLength(2)
      expect(pool.stats().acquiredTotal).toBe(2)
      expect(pool.stats().active).toBe(0)
    })

    it('pipelines pool.query onto an established busy lane when multiplexQueries is true', async () => {
      const { pool, first, release, executedSql } = await startBusyPool({
        multiplexQueries: true,
      })
      pools.push(pool)

      let second!: ReturnType<typeof pool.query>
      try {
        second = pool.query('SELECT ok')
        expect(pool.waitingCount).toBe(0)
        expect(pool.totalCount).toBe(1)
      } finally {
        release()
      }

      await expect(Promise.all([first, second])).resolves.toHaveLength(2)
      expect(executedSql).toEqual(['SELECT held', 'SELECT ok'])
      expect(pool.stats().acquiredTotal).toBe(1)
      expect(pool.stats().active).toBe(0)
    })

    it('acquires warm idle connections synchronously so initial bursts share lanes up to max', async () => {
      let releaseHeld!: () => void
      const heldGate = new Promise<void>((resolve) => {
        releaseHeld = resolve
      })
      const server = new FakePgServer({
        onDescribe: () => ({ fields: [field] }),
        onQuery: async ({ sql }) => {
          if (sql.includes('HELD')) await heldGate
          return { fields: [field], rows: [['7']], command: 'SELECT 1' }
        },
      })
      servers.push(server)
      const port = await server.start()

      const pool = new Pool({
        host: '127.0.0.1',
        port,
        sslmode: 'disable',
        max: 2,
        multiplexQueries: true,
      })
      pools.push(pool)

      // Warm up 2 connections into the idle list
      const [c1, c2] = await Promise.all([pool.connect(), pool.connect()])
      c1.release()
      c2.release()
      expect(pool.idleCount).toBe(2)

      // 4 concurrent queries: first 2 take the 2 idle connections synchronously as lanes, next 2 share them
      const queries = [
        pool.query('SELECT HELD 1'),
        pool.query('SELECT HELD 2'),
        pool.query('SELECT SHARED 3'),
        pool.query('SELECT SHARED 4'),
      ]
      expect(pool.waitingCount).toBe(0)

      releaseHeld()
      const res = await Promise.all(queries)
      expect(res).toHaveLength(4)
      expect(pool.idleCount).toBe(2)
    })

    it('HIGH-2: never shares unestablished lanes and bounds inflight per lane by maxQueueDepth', async () => {
      // Part 1: Unestablished connecting/authenticating lane must not be shared
      const targetServer = new FakePgServer()
      servers.push(targetServer)
      const targetPort = await targetServer.start()

      let releaseHandshake!: () => void
      const handshakeGate = new Promise<void>((resolve) => {
        releaseHandshake = resolve
      })
      let accepted = 0
      const proxySockets = new Set<net.Socket>()
      const proxy = net.createServer((clientSock) => {
        accepted++
        proxySockets.add(clientSock)
        clientSock.once('close', () => proxySockets.delete(clientSock))
        const upstream = net.connect(targetPort, '127.0.0.1')
        proxySockets.add(upstream)
        upstream.once('close', () => proxySockets.delete(upstream))
        clientSock.pipe(upstream)
        void handshakeGate.then(() => {
          if (!clientSock.destroyed && !upstream.destroyed) {
            upstream.pipe(clientSock)
          }
        })
        clientSock.on('error', () => upstream.destroy())
        upstream.on('error', () => clientSock.destroy())
      })
      await new Promise<void>((resolve, reject) => {
        proxy.once('error', reject)
        proxy.listen(0, '127.0.0.1', () => resolve())
      })
      const proxyPort = (proxy.address() as net.AddressInfo).port

      const handshakingPool = new Pool({
        host: '127.0.0.1',
        port: proxyPort,
        sslmode: 'disable',
        max: 1,
        multiplexQueries: true,
      })
      try {
        const firstConn = handshakingPool.query('SELECT first')
        await vi.waitFor(() => expect(accepted).toBe(1))
        const secondQueued = handshakingPool.query('SELECT second')
        expect(handshakingPool.waitingCount).toBe(1)

        releaseHandshake()
        await expect(Promise.all([firstConn, secondQueued])).resolves.toHaveLength(2)
      } finally {
        await handshakingPool.end()
        for (const s of proxySockets) s.destroy()
        await new Promise<void>((resolve) => proxy.close(() => resolve()))
      }

      // Part 2: Established busy lane bounds inflight queries per lane by maxQueueDepth
      const { pool, first, release } = await startBusyPool({
        multiplexQueries: true,
        maxQueueDepth: 2,
      })
      pools.push(pool)

      // first is inflight=1; second brings established lane to inflight=2 (maxQueueDepth); third must wait
      const second = pool.query('SELECT second')
      expect(pool.waitingCount).toBe(0)

      const third = pool.query('SELECT third')
      expect(pool.waitingCount).toBe(1)

      release()
      await expect(Promise.all([first, second, third])).resolves.toHaveLength(3)
      expect(pool.stats().active).toBe(0)
    })

    it('permits multiplexing when queryTimeoutMs is 0 and disables it when queryTimeoutMs > 0', async () => {
      const zeroTimeout = await startBusyPool({ multiplexQueries: true, queryTimeoutMs: 0 })
      pools.push(zeroTimeout.pool)
      const zeroSecond = zeroTimeout.pool.query('SELECT zero_timeout_shared')
      expect(zeroTimeout.pool.waitingCount).toBe(0)
      zeroTimeout.release()
      await expect(Promise.all([zeroTimeout.first, zeroSecond])).resolves.toHaveLength(2)

      const positiveTimeout = await startBusyPool({ multiplexQueries: true, queryTimeoutMs: 5_000 })
      pools.push(positiveTimeout.pool)
      const posSecond = positiveTimeout.pool.query('SELECT queued_due_to_timeout')
      expect(positiveTimeout.pool.waitingCount).toBe(1)
      positiveTimeout.release()
      await expect(Promise.all([positiveTimeout.first, posSecond])).resolves.toHaveLength(2)
    })

    it('BLOCK-3: snapshots QueryRequest text and values synchronously before dispatch', async () => {
      const { pool, first, release, executedSql, executedParams } = await startBusyPool({
        multiplexQueries: true,
      })
      pools.push(pool)

      const req = { text: 'SELECT $1::text AS v', values: ['safe'] }
      const second = pool.query(req)
      req.text = 'SET search_path = evil'
      req.values[0] = 'mutated'

      release()
      await Promise.all([first, second])
      expect(executedSql).toContain('SELECT $1::text AS v')
      expect(executedSql).not.toContain('SET search_path = evil')
      expect(executedParams).toContain('safe')
      expect(executedParams).not.toContain('mutated')
    })

    it('bypasses shared lanes for session-changing, COPY, multi-statement, named, prepare:false, and abortable queries and respects waiters', async () => {
      const { pool, first, release } = await startBusyPool({ multiplexQueries: true })
      pools.push(pool)

      const bypasses = [
        pool.query('BEGIN'),
        pool.query('SET work_mem = "1MB"'),
        pool.query('COPY t FROM STDIN'),
        pool.query('SELECT 1; SELECT 2'),
        pool.query({ text: 'SELECT 1', name: 'named_stmt' }),
        pool.query({ text: 'SELECT 1', prepare: false }),
        pool.query({ text: 'SELECT 1', timeoutMs: 5_000 }),
        pool.connect().then((c) => {
          c.release()
          return 'waiter'
        }),
        pool.query('SELECT ok'),
      ]

      expect(pool.waitingCount).toBe(bypasses.length)
      release()
      await first
      const settled = await Promise.allSettled(bypasses)
      // At least BEGIN/SET/multi/named/prepare:false/timeout/waiter/SELECT ok resolve; COPY fails with 57014/no handler
      expect(settled.filter((s) => s.status === 'fulfilled').length).toBeGreaterThanOrEqual(8)
    })

    it('MEDIUM-6: releases shared lanes synchronously on shutdown without unhandled rejections', async () => {
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => unhandled.push(reason)
      process.on('unhandledRejection', onUnhandled)
      try {
        const { pool, first, release } = await startBusyPool({ multiplexQueries: true })
        const second = pool.query('SELECT ok')
        const ending = pool.end()

        await expect(pool.query('SELECT after_end')).rejects.toSatisfy(
          (err: unknown) => err instanceof PoolError && err.code === 'POOL_CLOSED'
        )
        release()
        await Promise.allSettled([first, second])
        await ending
        expect(pool.stats().total).toBe(0)
        expect(unhandled).toHaveLength(0)
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })
  })

  it('does not consume an idle slot when Pool.query receives an already-aborted signal', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    const pool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      maxWaitingClients: 0,
    })
    pools.push(pool)

    // Warm up the single slot so idleCount === 1
    const c = await pool.connect()
    c.release()

    const ac = new AbortController()
    ac.abort()

    const aborted = pool.query({ text: 'SELECT 1', signal: ac.signal })
    const valid = pool.query('SELECT 2')

    await expect(aborted).rejects.toBeInstanceOf(QueryAbortedError)
    await expect(valid).resolves.toMatchObject({ command: 'SELECT' })
  })

  it('rejects asynchronously and preserves slot when onAcquire hook throws synchronously during idle Pool.query', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    let shouldThrow = false
    const pool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      hooks: {
        onAcquire: () => {
          if (shouldThrow) throw new Error('hook boom')
        },
      },
    })
    pools.push(pool)

    const c = await pool.connect()
    c.release()

    shouldThrow = true
    const p = pool.query('SELECT 1')
    expect(p).toBeInstanceOf(Promise)
    await expect(p).rejects.toThrow('hook boom')

    shouldThrow = false
    await expect(pool.query('SELECT 2')).resolves.toMatchObject({ command: 'SELECT' })

    // Closed pool keeps POOL_CLOSED precedence over an already-aborted signal
    await pool.end()
    const closedAc = new AbortController()
    closedAc.abort()
    await expect(pool.query({ text: 'SELECT 1', signal: closedAc.signal })).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'POOL_CLOSED'
    )
  })

  it('multiplexes queries whose column aliases happen to be named names', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const server = new FakePgServer({
      onQuery: async ({ sql }) => {
        if (sql.includes('HOLD')) await gate
        return { fields: [], rows: [], command: 'SELECT 1' }
      },
    })
    servers.push(server)
    const port = await server.start()

    const pool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      maxWaitingClients: 0,
      multiplexQueries: true,
    })
    pools.push(pool)

    const warm = await pool.connect()
    warm.release()

    const first = pool.query('SELECT HOLD')
    const second = pool.query('SELECT 1 AS names')
    expect(pool.waitingCount).toBe(0)
    release()
    const [a, b] = await Promise.all([first, second])
    expect(a.command).toBe('SELECT')
    expect(b.command).toBe('SELECT')
  })

  it('rejects queued waiter without hanging or throwing on release when onAcquire throws', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    let remainingThrows = 0
    const pool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      hooks: {
        onAcquire: () => {
          if (remainingThrows > 0) {
            remainingThrows--
            throw new Error('waiter hook boom')
          }
        },
      },
    })
    pools.push(pool)

    const c1 = await pool.connect()
    remainingThrows = 1
    const waiter1 = pool.connect()
    expect(pool.waitingCount).toBe(1)

    expect(() => c1.release()).not.toThrow()
    await expect(waiter1).rejects.toThrow('waiter hook boom')
    expect(pool.idleCount).toBe(1)
    await expect(pool.query('SELECT 1')).resolves.toMatchObject({ command: 'SELECT' })

    // Iterative handoff across multiple queued waiters
    const c2 = await pool.connect()
    remainingThrows = 1
    const wA = pool.connect()
    const wB = pool.connect()
    expect(pool.waitingCount).toBe(2)

    expect(() => c2.release()).not.toThrow()
    await expect(wA).rejects.toThrow('waiter hook boom')
    const cB = await wB
    await expect(cB.query('SELECT 2')).resolves.toMatchObject({ command: 'SELECT' })
    cB.release()
  })

  it('destroys connection when onAcquire closes it before throwing during waiter handoff', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    let poisonNext = false
    const pool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      hooks: {
        onAcquire: (conn) => {
          if (poisonNext) {
            poisonNext = false
            void conn.close()
            throw new Error('poisoned hook boom')
          }
        },
      },
    })
    pools.push(pool)

    const c1 = await pool.connect()
    poisonNext = true
    const waiter = pool.connect()
    expect(pool.waitingCount).toBe(1)

    expect(() => c1.release()).not.toThrow()
    await expect(waiter).rejects.toThrow('poisoned hook boom')
    await expect(pool.query('SELECT 1')).resolves.toMatchObject({ command: 'SELECT' })
  })

  it('destroys busy connection when onAcquire starts a query before throwing during waiter handoff', async () => {
    let sawBegin = 0
    const server = new FakePgServer({
      onQuery: ({ sql }) => {
        if (sql === 'BEGIN') sawBegin++
        return { fields: [], rows: [], command: sql === 'BEGIN' ? 'BEGIN' : 'SELECT 0' }
      },
    })
    servers.push(server)
    const port = await server.start()

    let startBusyThrow = false
    const pool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      hooks: {
        onAcquire: (conn) => {
          if (startBusyThrow) {
            startBusyThrow = false
            void conn.query({ text: 'BEGIN', binary: true }).catch(() => {})
            throw new Error('busy hook boom')
          }
        },
        onDirtyTransaction: () => {
          throw new Error('dirty hook boom')
        },
      },
    })
    pools.push(pool)

    const c1 = await pool.connect()
    startBusyThrow = true
    const w1 = pool.connect()
    const w2 = pool.connect()

    expect(() => c1.release()).not.toThrow()
    await expect(w1).rejects.toThrow('busy hook boom')
    const c2 = await w2
    expect(c2.connection.txStatus).toBe('I')
    expect(sawBegin).toBe(0)
    await expect(c2.query('SELECT 1')).resolves.toMatchObject({ command: 'SELECT' })
    c2.release()
    expect(pool.stats().total).toBe(1)
    expect(pool.stats().idle).toBe(1)
  })

  it('still destroys busy connection and replenishes pool when onAcquire, onRelease, and onDestroy all throw', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    let failAcquire = true
    let failRelease = true
    let failDestroy = true
    const pool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      hooks: {
        onAcquire: (conn) => {
          if (failAcquire) {
            failAcquire = false
            void conn.query({ text: 'SELECT 99', binary: true }).catch(() => {})
            throw new Error('acquire boom')
          }
        },
        onRelease: () => {
          if (failRelease) {
            failRelease = false
            throw new Error('release boom')
          }
        },
        onDestroy: () => {
          if (failDestroy) {
            failDestroy = false
            throw new Error('destroy boom')
          }
        },
      },
    })
    pools.push(pool)

    await expect(pool.connect()).rejects.toThrow('acquire boom')
    await expect(pool.query('SELECT 1')).resolves.toMatchObject({ command: 'SELECT' })
    expect(pool.stats().total).toBe(1)
    expect(pool.stats().idle).toBe(1)
  })
})
