// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { STAFF_WORK_CATALOG_SEED_VERSION } from '../../src/domain/compensationPolicies.js'
import { createIdosiServer } from './server.mjs'

it('links office and support accounts and keeps attendance and hourly pay scoped to the selected profile on VPS', async () => {
  const date = '2026-09-22'
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(`${date}T08:40:00+07:00`))
  const directory = await mkdtemp(resolve(tmpdir(), 'idosi-store-role-'))
  const { server, runtime } = createIdosiServer({
    databasePath: resolve(directory, 'state.sqlite'),
    imagesDirectory: resolve(directory, 'images'),
    bootstrapToken: 'dual-role-fixture',
    automaticRevenueBonusEnabled: false,
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const base = `http://127.0.0.1:${server.address().port}`
  const password = 'Synthetic-dual-role-password'
  const storeId = 'DOSII-01'
  const location = { latitude: 10.8, longitude: 106.7, accuracy: 5 }
  const office = {
    id: 'VP1', name: 'Nhân viên văn phòng', unit: 'office', storeId: 'OFFICE', status: 'Đang làm việc',
    phone: '0901234567', cccd: '079123456789', address: '12 Đường Mẫu', startDate: '2026-08-01', age: 27,
    employmentType: 'Full-Time', workShifts: [{ id: 'VP-AM', start: '08:30', end: '17:30', name: 'Giờ hành chính' }],
  }
  const support = { id: 'HT1', name: 'Nhân viên HTKD', unit: 'business_support', storeId: 'BUSINESS_SUPPORT', status: 'Đang làm việc' }
  const request = async (path, body, token, status = 200, headers = {}) => {
    const response = await fetch(`${base}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const result = await response.json()
    expect(response.status, JSON.stringify(result)).toBe(status)
    return result
  }
  const version = () => runtime.database.database.prepare("SELECT version FROM app_state WHERE scope_key = 'global'").get().version
  const command = (token, type, payload, status = 200) => request(
    '/api/command', { type, payload, expectedVersion: version(), includeState: false },
    token, status, { 'idempotency-key': crypto.randomUUID() },
  )
  const signIn = (username) => request('/api/login', { username, password })
  const sourcePath = (unit, id = '', targetStore = storeId) => `/api/store-employee-sources?${new URLSearchParams({
    storeId: targetStore, unit, ...(id ? { employeeId: id } : {}),
  })}`
  const select = (token, option) => request('/api/session/role', option, token)
  const home = (token) => request('/api/system-screens/employee-home', null, token)
  try {
    await request('/api/bootstrap', {
      username: 'role.admin', password,
      initialState: {
        staffWorkCatalogSeedVersion: STAFF_WORK_CATALOG_SEED_VERSION,
        stores: [{ id: storeId, name: 'DOSII Cửa hàng thử nghiệm' }, { id: 'DOSII-02', name: 'Cửa hàng khác' }],
        employees: [office, support, { id: 'VP2', unit: 'office', storeId: 'OFFICE', name: 'Chưa cấp tài khoản' },
          { id: 'QL1', unit: 'store_manager', storeId, name: 'Quản lý cửa hàng' }],
        supportWorkSchedules: [{ id: 'HT-AM', employeeId: 'HT1', date, start: '08:30', end: '17:30' }],
        shiftDefinitions: [{ id: 'CH-AM', storeId, name: 'Ca sáng', start: '08:40', end: '12:40', active: true }],
        schedule: [], attendance: [], orders: [], tasks: [], workCatalogItems: [],
      },
    }, null, 201, { 'x-idosi-bootstrap-token': 'dual-role-fixture' })
    const { token: admin } = await signIn('role.admin')
    for (const [username, role, employeeId, assignedStore] of [
      ['role.office', 'employee', office.id, office.storeId],
      ['role.support', 'business_support', support.id, support.storeId],
      ['role.manager', 'store_manager', 'QL1', storeId],
    ]) {
      await command(admin, 'user.create', { username, password, role, storeId: assignedStore, employeeId }, 201)
    }
    const { token: manager } = await signIn('role.manager')
    expect((await request(sourcePath('office'), null, manager)).employees).toEqual([{ id: 'VP1', name: office.name }])
    expect((await request(sourcePath('business_support'), null, manager)).employees).toEqual([{ id: 'HT1', name: support.name }])
    expect((await request(sourcePath('office', office.id), null, manager)).employee).toEqual({
      id: office.id, name: office.name, phone: office.phone, cccd: office.cccd,
      address: office.address, startDate: office.startDate, age: office.age,
    })
    await request(sourcePath('office', '', 'DOSII-02'), null, manager, 403)
    const { token: supportBeforeLink } = await signIn('role.support')
    const link = (actor, linkedEmployeeId, employmentType, hourlyRate) => command(actor, 'employee.create', {
      storeId, unit: 'store', linkedEmployeeId, employmentType, hourlyRate, name: 'Tên gửi từ trình duyệt',
    }, 201)
    const officeStore = (await link(manager, office.id, 'Full-Time', 31_000)).employee
    const supportStore = (await link(supportBeforeLink, support.id, 'Part-Time', 27_000)).employee
    expect(officeStore).toMatchObject({
      name: office.name, phone: office.phone, cccd: office.cccd, address: office.address, age: office.age,
      employmentType: 'Full-Time', payBasis: 'hourly', hourlyRate: 31_000,
    })
    expect((await request(sourcePath('office'), null, admin)).employees).toEqual([])
    await command(manager, 'employee.create', {
      storeId, unit: 'store', linkedEmployeeId: office.id, hourlyRate: 31_000,
    }, 409)
    const updated = await command(manager, 'employee.update', {
      employeeId: officeStore.id, hourlyRate: 32_000, name: 'Tên thử sửa', linkedEmployeeId: support.id,
    })
    expect(updated.employee).toMatchObject({ name: office.name, linkedEmployeeId: office.id, hourlyRate: 32_000 })
    await command(admin, 'schedule.assign', { storeId, date, employeeIds: [officeStore.id], shiftIds: ['CH-AM'] })

    const officeSession = await signIn('role.office')
    expect(officeSession.user.needsRoleSelection).toBe(true)
    expect(officeSession.user.availableRoles.map((option) => option.label)).toEqual(['Nhân viên văn phòng', 'Nhân viên cửa hàng'])
    const [officeOption, officeStoreOption] = officeSession.user.availableRoles
    const officeToken = officeSession.token
    await request(sourcePath('office'), null, officeToken, 403)
    await select(officeToken, officeOption)
    const officeAttendance = (await command(officeToken, 'attendance.check_in', { location }, 201)).attendance
    expect(officeAttendance).toMatchObject({ employeeId: office.id, storeId: 'OFFICE' })
    const storeSelection = await select(officeToken, officeStoreOption)
    expect(storeSelection.bootstrap.state.employees.map((employee) => employee.id)).toEqual([officeStore.id])
    expect(storeSelection.bootstrap.state.attendance).toEqual([])
    const storeAttendance = (await command(officeToken, 'attendance.check_in', { shiftId: 'CH-AM', location }, 201)).attendance
    expect(storeAttendance).toMatchObject({ employeeId: officeStore.id, storeId })
    expect((await home(officeToken)).state.attendance.map((record) => record.id)).toEqual([storeAttendance.id])
    await select(officeToken, officeOption)
    expect((await home(officeToken)).state.attendance.map((record) => record.id)).toEqual([officeAttendance.id])

    const supportSession = await signIn('role.support')
    expect(supportSession.user.needsRoleSelection).toBe(true)
    expect(supportSession.user.availableRoles).toHaveLength(2)
    const supportOption = supportSession.user.availableRoles.find((option) => option.role === 'business_support')
    const supportStoreOption = supportSession.user.availableRoles.find((option) => option.employeeId === supportStore.id)
    await select(supportSession.token, supportStoreOption)
    await select(supportSession.token, supportOption)
    const supportAttendance = await command(supportSession.token, 'attendance.check_in', { shiftId: 'HT-AM', location }, 201)
    expect(supportAttendance.attendance).toMatchObject({ employeeId: support.id, storeId: support.storeId })

    vi.setSystemTime(new Date(`${date}T12:40:00+07:00`))
    await select(officeToken, officeStoreOption)
    await command(officeToken, 'attendance.check_out', { attendanceId: storeAttendance.id, cashRevenue: 0, transferRevenue: 0, location })
    vi.setSystemTime(new Date('2026-10-01T09:00:00+07:00'))
    const { token: payrollAdmin } = await signIn('role.admin')
    const payroll = await command(payrollAdmin, 'payroll.close', { storeId, period: '2026-09' }, 201)
    expect(payroll.period.rows.find((row) => row.employeeId === officeStore.id)).toMatchObject({ hours: 4, baseSalary: 128_000 })
  } finally {
    await new Promise((done) => server.close(done))
    await rm(directory, { recursive: true, force: true })
    vi.useRealTimers()
  }
}, 30_000)
