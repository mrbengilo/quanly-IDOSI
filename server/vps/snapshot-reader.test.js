// @vitest-environment node
import { Buffer } from 'node:buffer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { createIdosiServer } from './server.mjs'
import { runWithSqliteMetrics } from './sqlite-d1.mjs'
import { hydrateStateSnapshot } from '../worker.js'

it('keeps health and real login responsive during long SQLite reads and cold sales calculations', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'idosi-background-snapshot-'))
  const { server, runtime } = createIdosiServer({
    databasePath: resolve(directory, 'state.sqlite'), imagesDirectory: resolve(directory, 'images'),
    bootstrapToken: 'background-test', automaticRevenueBonusEnabled: false,
    backgroundSnapshotReads: true,
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = async (path, body, headers = {}) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
    const payload = await response.json()
    expect(response.ok, JSON.stringify(payload.error)).toBe(true)
    return payload
  }
  try {
    const checkInAt = new Date().toISOString()
    await post('/api/bootstrap', {
      username: 'background.admin', password: 'synthetic-background-test-password',
      initialState: { stores: [{ id: 'S1' }, { id: 'S2' }],
        employees: [
          { id: 'E1', storeId: 'S1', unit: 'store', status: 'Đang làm việc' },
          { id: 'E2', storeId: 'S2', unit: 'store', status: 'Đang làm việc' },
          { id: 'M1', storeId: 'S1', unit: 'store_manager', role: 'store_manager', status: 'Đang làm việc' },
          { id: 'H1', storeId: 'BUSINESS_SUPPORT', unit: 'business_support', role: 'business_support', status: 'Đang làm việc' },
        ],
        attendance: [{ id: 'A1', storeId: 'S1', employeeId: 'E1', checkInAt,
          checklistSnapshot: { source: 'work-catalog', storeChecklistRepairVersion: 1, tasks: [] } }],
        tasks: [{ id: 'T1', storeId: 'S1', employeeId: 'E1' }, { id: 'T2', storeId: 'S2', employeeId: 'E2' }],
        orders: [{ id: 'O1', storeId: 'S1', employeeId: 'E1', amount: 100, createdAt: '2026-11-17T01:00:00Z' },
          { id: 'O2', storeId: 'S2', employeeId: 'E2', amount: 200, createdAt: '2026-11-17T01:00:00Z' }],
      },
    }, { 'x-idosi-bootstrap-token': 'background-test' })
    const db = runtime.database
    const password = 'synthetic-background-test-password'
    const admin = await post('/api/login', { username: 'background.admin', password })
    const accounts = [
      { username: 'background.employee', role: 'employee', storeId: 'S1', employeeId: 'E1' },
      { username: 'background.manager', role: 'store_manager', storeId: 'S1', employeeId: 'M1' },
      { username: 'background.support', role: 'business_support', storeId: 'BUSINESS_SUPPORT', employeeId: 'H1' },
    ]
    for (const account of accounts) {
      await post('/api/command', { type: 'user.create', payload: { ...account, password, displayName: account.username } },
        { authorization: `Bearer ${admin.token}`, 'idempotency-key': `background-create-${account.employeeId}` })
    }
    const employee = await post('/api/login', { username: 'background.employee', password })
    let finished = false
    const slow = db.snapshotReader.query(`WITH RECURSIVE n(x) AS (
      VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x < 8000000
    ) SELECT sum(x) AS total FROM n`, []).then((rows) => { finished = true; return rows })
    let screenFinished = false
    const collections = ['stores', 'employees', 'supportTransfers', 'attendance', 'schedule']
    const screenRead = db.readSystemStateSnapshot('global', collections, 'support-transfers', ['E1'])
    // Duplicate polling of the same version must share one worker read.
    const queueLength = db.snapshotReader.queue.length
    const duplicateScreenRead = db.readSystemStateSnapshot('global', collections, 'support-transfers', ['E1'])
    expect(db.snapshotReader.queue).toHaveLength(queueLength)
    const screen = screenRead.then((result) => { screenFinished = true; return result })
    let overviewFinished = false
    const overview = Promise.all([
      db.readFinanceOverview('2026-11'),
      db.readOrderSummaryRows({ storeId: 'S1', period: '2026-11' }),
      db.readSalesOverviewRows({ storeIds: ['s1', 's2'], period: '2026-11' }),
    ]).then((rows) => { overviewFinished = true; return rows })
    const storeScreens = ['employee-home', 'command-order', 'command-attendance']
    let storesFinished = false
    const stores = Promise.all(storeScreens.map(screen => db.readStoreStateSnapshot(
      'global', 'S1', 'E1', screen, '', screen === 'command-attendance' ? '2026-11-17' : '',
    ))).then(rows => { storesFinished = true; return rows })
    const bonus = db.readRevenueBonusStateSnapshot('global', 'S1', '2026-11-17')
    const employeeOrders = await db.readStoreStateSnapshot('global', 'S1', 'E1', 'employee-orders')
    expect(finished, 'employee orders must load while the reports reader is busy').toBe(false)
    expect(employeeOrders.entities.some(({ collection_key: key }) => key === 'orders')).toBe(true)
    const health = await fetch(`${base}/api/health`)
    expect(health.status).toBe(200)
    await health.arrayBuffer()
    const logins = await Promise.all(['background.admin', ...accounts.map((account) => account.username)]
      .map((username) => post('/api/login', { username, password })))
    expect(logins.every((login) => Boolean(login.token))).toBe(true)
    expect(finished, 'authentication must finish while the SQL worker is still busy').toBe(false)
    expect(screenFinished, 'the heavy screen must wait off the HTTP thread, without delaying authentication').toBe(false)
    expect(overviewFinished, 'overview reads must not block authentication either').toBe(false)
    expect(storesFinished, 'employee and pre-write store reads must not block authentication').toBe(false)
    expect((await slow)[0].total).toBe(32000004000000)
    const backgroundScreen = await screen
    const [finance, orders, salesOrders] = await overview
    const storeSnapshots = await stores
    const bonusSnapshot = await bonus
    const duplicateScreen = await duplicateScreenRead
    const systemReader = db.snapshotReader
    db.snapshotReader = null
    expect(backgroundScreen).toEqual(db.readSystemStateSnapshot('global', collections, 'support-transfers', ['E1']))
    expect(finance).toEqual(db.readFinanceOverview('2026-11'))
    expect(orders).toEqual(db.readOrderSummaryRows({ storeId: 'S1', period: '2026-11' }))
    expect(salesOrders).toEqual(db.readSalesOverviewRows({ storeIds: ['s1', 's2'], period: '2026-11' }))
    expect(salesOrders.map(row => JSON.parse(row.value_json).id)).toEqual(['O1', 'O2'])
    expect(orders.map(row => JSON.parse(row.value_json).id)).toEqual(['O1'])
    for (const [index, screen] of storeScreens.entries()) {
      expect(storeSnapshots[index]).toEqual(db.readStoreStateSnapshot('global', 'S1', 'E1', screen, '',
        screen === 'command-attendance' ? '2026-11-17' : ''))
    }
    expect(bonusSnapshot).toEqual(db.readRevenueBonusStateSnapshot('global', 'S1', '2026-11-17'))
    expect(duplicateScreen.row).not.toBe(backgroundScreen.row)
    const hydrated = hydrateStateSnapshot(backgroundScreen.row, backgroundScreen.manifests, backgroundScreen.entities)
    const duplicateHydrated = hydrateStateSnapshot(duplicateScreen.row, duplicateScreen.manifests, duplicateScreen.entities)
    expect(duplicateHydrated.value_json).toBe(hydrated.value_json)
    expect(duplicateHydrated._hydratedState).not.toBe(hydrated._hydratedState)
    db.snapshotReader = systemReader

    // Exactly the same SQL projection, including isolation, manifests and order.
    const background = await db.readStoreStateSnapshot('global', 'S1')
    const taskScreen = await db.readStoreStateSnapshot('global', 'S1', '', 'tasks')
    const reader = db.snapshotReader
    db.snapshotReader = null
    const synchronous = db.readStoreStateSnapshot('global', 'S1')
    const synchronousTaskScreen = db.readStoreStateSnapshot('global', 'S1', '', 'tasks')
    db.snapshotReader = reader
    expect(background).toEqual(synchronous)
    expect(taskScreen).toEqual(synchronousTaskScreen)
    expect(background.entities.filter((row) => row.collection_key === 'tasks')
      .map((row) => JSON.parse(row.value_json).id)).toEqual(['T1'])

    const metrics = { statements: 0, reads: 0, writes: 0, batches: 0, totalMs: 0, maxMs: 0 }
    const global = await runWithSqliteMetrics(metrics, () => db.readStateSnapshot('global'))
    expect(global.row).toBeTruthy()
    expect(metrics.reads).toBe(1)
    expect(metrics.maxStatement).toBe('readStateSnapshot:background')
    const version = Number(global.row.version)
    expect(await db.readStateSnapshot('global', { version, lastRequestId: global.row.last_request_id })).toEqual({ unchanged: true })
    db.database.prepare("UPDATE app_state SET version = version + 1 WHERE scope_key = 'global'").run()
    expect(Number((await db.readStateSnapshot('global')).row.version)).toBe(version + 1)
    await expect(reader.query("DELETE FROM app_state", [])).rejects.toThrow(/readonly|read-only/iu)
    expect(db.database.prepare('SELECT count(*) AS n FROM app_state').get().n).toBe(1)
    // A cold summary must also perform CPU work off the HTTP loop, not merely
    // SELECT in the worker and then transfer a large raw history back to it.
    const serialized = JSON.stringify({ id: 'SYNTHETIC-CPU', date: '2026-11-17', amount: 1000,
      items: [{ productId: 'P1', productName: 'Áo nữ', quantity: 2 }] })
    const projection = { type: 'sales-overview', scope: { period: '2026-11' } }
    let projectionFinished = false
    const calculated = reader.query(`WITH RECURSIVE n(x) AS (
      VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 35000
    ) SELECT ? AS value_json, ? AS value_bytes FROM n`, [serialized, Buffer.byteLength(serialized)], projection)
      .then((result) => { projectionFinished = true; return result })
    const concurrentHealth = await fetch(`${base}/api/health`)
    expect(concurrentHealth.status).toBe(200)
    await concurrentHealth.arrayBuffer()
    expect((await post('/api/login', { username: 'background.admin', password })).token).toBeTruthy()
    expect(projectionFinished, 'health must complete while the cold summary is still calculating').toBe(false)
    expect(await calculated).toMatchObject({ orders: 35000, quantity: 70000, weight: { totalKg: 14000 } })
    await expect(reader.query('SELECT ? AS value_json, 1 AS value_bytes', [serialized], projection))
      .rejects.toMatchObject({ status: 500, code: 'STATE_ENTITY_CORRUPT' })
    // A failed query must not poison subsequent reads.
    expect((await reader.query('SELECT 42 AS value', []))[0].value).toBe(42)
    const currentVersion = (await db.readStoreStateSnapshot('global', 'S1', 'E1', 'employee-orders')).row.version
    const cleanupKey = 'account-avatars:mutation-cleanup:background-test'
    const marker = JSON.stringify({ phase: 'prepared', status: 'pending', keys: [], preservedKeys: [] })
    db.database.prepare('INSERT INTO system_metadata (meta_key, value_json, version, updated_at) VALUES (?, ?, 1, ?)')
      .run(cleanupKey, marker, checkInAt)
    const cleanupMarker = () => db.database.prepare('SELECT value_json FROM system_metadata WHERE meta_key = ?').get(cleanupKey)
    let reportsFinished = false
    const report = reader.query(`WITH RECURSIVE n(x) AS (
      VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x < 8000000
    ) SELECT sum(x) AS total FROM n`, []).then(() => { reportsFinished = true })
    const order = {
      type: 'order.create', expectedVersion: currentVersion,
      payload: { storeId: 'S1', amount: 100_000, customerName: 'Khách thử nghiệm', paymentMethod: 'Chuyển khoản',
        gender: 'Nữ', occupation: 'Buôn bán/kinh doanh', acquisitionChannel: 'Facebook' },
    }
    const headers = { authorization: `Bearer ${employee.token}`, 'idempotency-key': 'order.create:background-employee-order' }
    const saved = await post('/api/command', order, headers)
    expect(saved.order).toMatchObject({ storeId: 'S1', employeeId: 'E1', attendanceId: 'A1' })
    expect(reportsFinished, 'order creation must finish while the reports reader is busy').toBe(false)
    expect((await post('/api/command', order, headers)).order.id).toBe(saved.order.id)
    expect(cleanupMarker()?.value_json).toBe(marker)
    const maintenance = await fetch(`${base}/api/command`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'notification.mark_all_read:background-test' },
      body: JSON.stringify({ type: 'notification.mark_all_read', expectedVersion: saved.version }),
    })
    expect(maintenance.status).toBe(503)
    expect(await maintenance.json()).toMatchObject({ error: { code: 'ACCOUNT_AVATAR_CLEANUP_RETRY' } })
    expect(cleanupMarker()).toBeUndefined()
    expect(reportsFinished, 'avatar cleanup must read its references without waiting for report history').toBe(false)
    await report
    reader.close()
    await expect(reader.query('SELECT 1', [])).rejects.toThrow(/closed/iu)
  } finally {
    await new Promise((done) => server.close(done))
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
