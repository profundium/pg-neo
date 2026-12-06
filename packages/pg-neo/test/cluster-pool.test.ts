import { afterEach, describe, expect, it } from 'vitest'
import { ClusterPool, classifyQueryRole } from '../src/cluster-pool.js'
import { PoolError } from '../src/errors.js'
import { FakePgServer } from './helpers/fake-pg-server.js'

describe('ClusterPool RW routing & failover', () => {
  const servers: FakePgServer[] = []
  const clusters: ClusterPool[] = []

  afterEach(async () => {
    while (clusters.length > 0) {
      const c = clusters.pop()
      if (c) await c.end()
    }
    while (servers.length > 0) {
      const s = servers.pop()
      if (s) await s.close()
    }
  })

  it('classifies SQL statements conservatively into read vs write', () => {
    expect(classifyQueryRole('SELECT * FROM users')).toBe('read')
    expect(classifyQueryRole('-- header\n/* note */ SELECT 1')).toBe('read')
    expect(classifyQueryRole('SHOW work_mem')).toBe('read')
    expect(classifyQueryRole('EXPLAIN SELECT 1')).toBe('read')
    expect(classifyQueryRole('VALUES (1, 2)')).toBe('read')
    expect(classifyQueryRole('SELECT * FROM users FOR UPDATE')).toBe('write')
    expect(classifyQueryRole('SELECT * INTO tmp FROM users')).toBe('write')
    expect(classifyQueryRole('WITH ins AS (INSERT INTO t VALUES (1)) SELECT * FROM t')).toBe(
      'write'
    )
    expect(classifyQueryRole('UPDATE users SET active = true')).toBe('write')
    expect(classifyQueryRole('SELECT 1; DELETE FROM users')).toBe('write')
  })

  it('routes explicit primary and replicas with round-robin and auto classification', async () => {
    const primaryLog: string[] = []
    const rep1Log: string[] = []
    const rep2Log: string[] = []

    const primarySrv = new FakePgServer({
      parameters: { in_hot_standby: 'off', default_transaction_read_only: 'off' },
      onQuery: ({ sql }) => {
        primaryLog.push(sql)
        return { fields: [], rows: [], command: 'PRIMARY' }
      },
    })
    const rep1Srv = new FakePgServer({
      parameters: { in_hot_standby: 'on', default_transaction_read_only: 'on' },
      onQuery: ({ sql }) => {
        rep1Log.push(sql)
        return { fields: [], rows: [], command: 'REP1' }
      },
    })
    const rep2Srv = new FakePgServer({
      parameters: { in_hot_standby: 'on', default_transaction_read_only: 'on' },
      onQuery: ({ sql }) => {
        rep2Log.push(sql)
        return { fields: [], rows: [], command: 'REP2' }
      },
    })
    servers.push(primarySrv, rep1Srv, rep2Srv)
    const [pPort, r1Port, r2Port] = await Promise.all([
      primarySrv.start(),
      rep1Srv.start(),
      rep2Srv.start(),
    ])

    const cluster = new ClusterPool({
      primary: { host: '127.0.0.1', port: pPort, sslmode: 'disable' },
      replicas: [
        { host: '127.0.0.1', port: r1Port, sslmode: 'disable' },
        { host: '127.0.0.1', port: r2Port, sslmode: 'disable' },
      ],
      replicaStrategy: 'round-robin',
    })
    clusters.push(cluster)

    await cluster.write('INSERT INTO items VALUES (1)')
    await cluster.read('SELECT 1')
    await cluster.read('SELECT 2')
    await cluster.query('SELECT 3', undefined, { role: 'auto' })
    await cluster.query('DELETE FROM items', undefined, { role: 'auto' })

    expect(primaryLog).toEqual(['INSERT INTO items VALUES (1)', 'DELETE FROM items'])
    expect(rep1Log).toEqual(['SELECT 1', 'SELECT 3'])
    expect(rep2Log).toEqual(['SELECT 2'])

    // Read-only transaction routes to replica; write transaction routes to primary
    await cluster.tx(
      async (tx) => {
        await tx.query('SELECT 99')
      },
      { readOnly: true }
    )
    await cluster.tx(async (tx) => {
      await tx.query('INSERT INTO items VALUES (2)')
    })
    expect(rep2Log).toContain('SELECT 99')
    expect(primaryLog).toContain('INSERT INTO items VALUES (2)')
  })

  it('supports unified multi-host config splitting read-write vs prefer-standby', async () => {
    const pLog: string[] = []
    const rLog: string[] = []
    const pSrv = new FakePgServer({
      parameters: { in_hot_standby: 'off', default_transaction_read_only: 'off' },
      onQuery: ({ sql }) => {
        pLog.push(sql)
        return { fields: [], rows: [], command: 'OK' }
      },
    })
    const rSrv = new FakePgServer({
      parameters: { in_hot_standby: 'on', default_transaction_read_only: 'on' },
      onQuery: ({ sql }) => {
        rLog.push(sql)
        return { fields: [], rows: [], command: 'OK' }
      },
    })
    servers.push(pSrv, rSrv)
    const [pPort, rPort] = await Promise.all([pSrv.start(), rSrv.start()])

    const cluster = new ClusterPool({
      host: ['127.0.0.1', '127.0.0.1'],
      port: [pPort, rPort],
      sslmode: 'disable',
    })
    clusters.push(cluster)

    await cluster.write('UPDATE x SET a = 1')
    await cluster.read('SELECT a FROM x')
    expect(pLog).toEqual(['UPDATE x SET a = 1'])
    expect(rLog).toEqual(['SELECT a FROM x'])
  })

  it('fails over unhealthy replicas to primary and recovers after cooldown', async () => {
    const primaryLog: string[] = []
    const unhealthyEvents: Array<{ idx: number; cooldown: number }> = []
    const healthyEvents: number[] = []
    const failovers: string[] = []

    const primarySrv = new FakePgServer({
      parameters: { in_hot_standby: 'off', default_transaction_read_only: 'off' },
      onQuery: ({ sql }) => {
        primaryLog.push(sql)
        return { fields: [], rows: [], command: 'PRIMARY' }
      },
    })
    const badSrv = new FakePgServer({
      parameters: { in_hot_standby: 'on', default_transaction_read_only: 'on' },
    })
    servers.push(primarySrv, badSrv)
    const pPort = await primarySrv.start()
    const badPort = await badSrv.start()

    // Stop badSrv initially so replica connection fails
    await badSrv.close()

    const cluster = new ClusterPool({
      primary: { host: '127.0.0.1', port: pPort, sslmode: 'disable' },
      replicas: [{ host: '127.0.0.1', port: badPort, sslmode: 'disable' }],
      replicaRetryDelayMs: 40,
      fallbackToPrimary: true,
      hooks: {
        onReplicaUnhealthy: (index, _err, cooldownMs) =>
          unhealthyEvents.push({ idx: index, cooldown: cooldownMs }),
        onReplicaHealthy: (index) => healthyEvents.push(index),
        onFailover: (_from, to) => failovers.push(to),
      },
    })
    clusters.push(cluster)

    await cluster.read('SELECT 1')
    expect(unhealthyEvents).toEqual([{ idx: 0, cooldown: 40 }])
    expect(failovers).toEqual(['primary'])
    expect(primaryLog).toEqual(['SELECT 1'])

    const statsAfterFail = cluster.stats()
    expect(statsAfterFail.replicas[0]?.healthy).toBe(false)
    expect(statsAfterFail.replicas[0]?.consecutiveFailures).toBe(1)

    // Without fallbackToPrimary, unhealthy replica raises NO_AVAILABLE_HOST
    const strictCluster = new ClusterPool({
      primary: { host: '127.0.0.1', port: pPort, sslmode: 'disable' },
      replicas: [{ host: '127.0.0.1', port: badPort, sslmode: 'disable' }],
      fallbackToPrimary: false,
    })
    clusters.push(strictCluster)
    await expect(strictCluster.read('SELECT 1')).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'NO_AVAILABLE_HOST'
    )

    // Wait past cooldown, spin up a healthy server on a new cluster to verify recovery hook
    const recoverLog: string[] = []
    let failFirst = true
    const recoverSrv = new FakePgServer({
      parameters: { in_hot_standby: 'on', default_transaction_read_only: 'on' },
      onQuery: ({ sql }) => {
        if (failFirst) {
          failFirst = false
          return { error: { code: '57P03', message: 'cannot execute query now' } }
        }
        recoverLog.push(sql)
        return { fields: [], rows: [], command: 'OK' }
      },
    })
    servers.push(recoverSrv)
    const recPort = await recoverSrv.start()

    const recCluster = new ClusterPool({
      primary: { host: '127.0.0.1', port: pPort, sslmode: 'disable' },
      replicas: [{ host: '127.0.0.1', port: recPort, sslmode: 'disable' }],
      replicaRetryDelayMs: 30,
      hooks: {
        onReplicaHealthy: (idx) => healthyEvents.push(idx),
      },
    })
    clusters.push(recCluster)

    // 1st read hits 57P03 -> marks unhealthy & falls back to primary
    await recCluster.read('SELECT from_rec')
    expect(recCluster.stats().replicas[0]?.healthy).toBe(false)

    // Wait cooldown and retry -> succeeds and triggers onReplicaHealthy
    await new Promise((r) => setTimeout(r, 45))
    await recCluster.read('SELECT recovered')
    expect(recoverLog).toEqual(['SELECT recovered'])
    expect(healthyEvents).toContain(0)
    expect(recCluster.stats().replicas[0]?.healthy).toBe(true)
  })

  it('destroys primary connection on 25006 read_only_sql_transaction and supports pipeline', async () => {
    const failovers: string[] = []
    let returnReadOnly = true
    const primarySrv = new FakePgServer({
      parameters: { in_hot_standby: 'off', default_transaction_read_only: 'off' },
      onQuery: ({ sql }) => {
        if (returnReadOnly && sql.includes('INSERT')) {
          returnReadOnly = false
          return {
            error: {
              code: '25006',
              message: 'cannot execute INSERT in a read-only transaction',
            },
          }
        }
        return { fields: [], rows: [], command: sql }
      },
    })
    servers.push(primarySrv)
    const pPort = await primarySrv.start()

    const cluster = new ClusterPool({
      primary: { host: '127.0.0.1', port: pPort, sslmode: 'disable', max: 1 },
      hooks: {
        onFailover: (role, target) => failovers.push(`${role}->${target}`),
      },
    })
    clusters.push(cluster)

    await expect(cluster.write('INSERT INTO x VALUES (1)')).rejects.toMatchObject({
      code: '25006',
    })
    expect(failovers).toEqual(['write->primary'])

    // Connection was destroyed on 25006, so next write dials a fresh connection
    await cluster.write('INSERT INTO x VALUES (2)')
    expect(primarySrv.totalConnections).toBe(2)

    const pRes = await cluster.pipeline(['SELECT 1', 'SELECT 2'])
    expect(pRes).toHaveLength(2)

    await cluster.end()
    await expect(cluster.write('SELECT 1')).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'POOL_CLOSED'
    )
  })

  it('routes readOnly tx, connect(read/write), random strategy, and asyncDispose', async () => {
    const pLog: string[] = []
    const rLog: string[] = []
    const primarySrv = new FakePgServer({
      parameters: { in_hot_standby: 'off', default_transaction_read_only: 'off' },
      onQuery: ({ sql }) => {
        pLog.push(sql)
        return { fields: [], rows: [], command: 'OK' }
      },
    })
    const replicaSrv = new FakePgServer({
      parameters: { in_hot_standby: 'on', default_transaction_read_only: 'on' },
      onQuery: ({ sql }) => {
        rLog.push(sql)
        return { fields: [], rows: [], command: 'OK' }
      },
    })
    servers.push(primarySrv, replicaSrv)
    const pPort = await primarySrv.start()
    const rPort = await replicaSrv.start()

    const cluster = new ClusterPool({
      primary: { host: '127.0.0.1', port: pPort, sslmode: 'disable' },
      replicas: [
        { host: '127.0.0.1', port: rPort, sslmode: 'disable' },
        { host: '127.0.0.1', port: rPort, sslmode: 'disable' },
      ],
      replicaStrategy: 'random',
    })

    const wClient = await cluster.connect('write')
    await wClient.query('INSERT INTO items VALUES (1)')
    wClient.release()

    const rClient = await cluster.connect('read')
    await rClient.query('SELECT * FROM items')
    rClient.release()

    await cluster.tx(async (tx) => tx.query('SELECT read_only_tx'), { readOnly: true })
    await cluster.tx(async (tx) => tx.query('UPDATE items SET a = 1'))

    expect(pLog).toEqual([
      'INSERT INTO items VALUES (1)',
      'BEGIN',
      'UPDATE items SET a = 1',
      'COMMIT',
    ])
    expect(rLog).toEqual([
      'SELECT * FROM items',
      'BEGIN READ ONLY',
      'SELECT read_only_tx',
      'COMMIT',
    ])

    await cluster[Symbol.asyncDispose]()
    expect(cluster.stats().closed).toBe(true)

    const closedReplicaSrv = new FakePgServer()
    servers.push(closedReplicaSrv)
    const deadPort = await closedReplicaSrv.start()
    await closedReplicaSrv.close()

    const strictTxCluster = new ClusterPool({
      primary: { host: '127.0.0.1', port: pPort, sslmode: 'disable' },
      replicas: [{ host: '127.0.0.1', port: deadPort, sslmode: 'disable' }],
      fallbackToPrimary: false,
    })
    await expect(
      strictTxCluster.tx(async (tx) => tx.query('SELECT 1'), { readOnly: true })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'NO_AVAILABLE_HOST'
    )
    await strictTxCluster.close()
  })
})
