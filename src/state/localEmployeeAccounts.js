import { employeeProfileKey } from '../domain/employeeAccountIdentity'
import { canonicalEmployeeStatus, EMPLOYEE_STATUS } from '../domain/employeeStatus'
import { verifyPassword } from '../security/passwords'
import { sameOperationalIdentifier, today } from '../utils'

export const isActiveLocalAccount = (status) => (
  !['tạm ngưng', 'tạm nghỉ', 'đã nghỉ việc', 'inactive', 'disabled'].includes(String(status ?? '').trim().toLowerCase())
)

export const authenticateLocalAccount = async ({ adminAccounts, managerAccounts, employees }, username, password) => {
  const submittedUsername = String(username || '').trim()
  const sources = [
    ...adminAccounts.map((account) => ({ account, source: 'admin' })),
    ...managerAccounts.map((account) => ({ account, source: 'manager' })),
    ...employees.filter((account) => !account.linkedEmployeeId).map((account) => ({ account, source: 'employee' })),
  ]
  const matched = sources.find(({ account }) => String(account.username || '').trim() === submittedUsername)
  const passwordMatches = matched?.account.passwordHash
    ? await verifyPassword(password, matched.account.passwordHash)
    : Boolean(matched?.account.legacyPassword) && matched.account.legacyPassword === password
  if (!passwordMatches) return { ok: false, message: 'Tên đăng nhập hoặc mật khẩu chưa đúng.' }
  if (!isActiveLocalAccount(matched.account.status)) {
    return { ok: false, message: 'Tài khoản hiện không ở trạng thái hoạt động.' }
  }
  return { ok: true, ...matched }
}

const localRoleOptionsForSession = ({ employees = [], stores = [] }, session) => {
  const rootId = session.employeeId || session.code
  if (session.role === 'admin') return [{ role: 'admin', label: 'Admin', employeeId: session.employeeId || null, storeId: null }]
  const root = employees.find((profile) => sameOperationalIdentifier(employeeProfileKey(profile), rootId))
  const storeId = root?.storeId || session.storeId || null
  const label = {
    employee: root?.unit === 'office' ? 'Nhân viên văn phòng' : 'Nhân viên',
    business_support: 'Hỗ trợ KD',
    store_manager: 'Quản lý CH',
  }[session.role]
  const options = [{
    role: session.role,
    label,
    employeeId: rootId,
    storeId: session.role === 'business_support' ? 'BUSINESS_SUPPORT' : storeId,
  }]
  for (const profile of employees) {
    if (!sameOperationalIdentifier(profile.linkedEmployeeId, rootId) || profile.deletedAt
      || canonicalEmployeeStatus(profile.status) !== EMPLOYEE_STATUS.ACTIVE) continue
    const unit = profile.unit || profile.unitType
    if (!['store', 'store_manager'].includes(unit)) continue
    const role = unit === 'store' ? 'employee' : 'store_manager'
    const employeeId = employeeProfileKey(profile)
    if (options.some((option) => option.role === role && option.storeId === profile.storeId && option.employeeId === employeeId)) continue
    options.push({
      role,
      label: unit === 'store' ? 'Nhân viên cửa hàng' : 'Quản lý CH',
      employeeId,
      storeId: profile.storeId || null,
      storeName: stores.find((store) => sameOperationalIdentifier(store.id, profile.storeId))?.name,
    })
  }
  const order = { store_manager: 0, employee: 1, business_support: 2 }
  return options.sort((left, right) => order[left.role] - order[right.role])
}

export const localSessionWithRoles = (state, baseSession) => {
  const availableRoles = localRoleOptionsForSession(state, baseSession)
  const initialRole = availableRoles.find((option) => option.role === baseSession.role)
  return {
    ...baseSession,
    storeId: initialRole?.storeId ?? baseSession.storeId,
    employeeId: initialRole?.employeeId ?? baseSession.employeeId,
    availableRoles,
    needsRoleSelection: availableRoles.length > 1,
  }
}

export const localStateForSelectedRole = (state, selected) => {
  const profile = state.employees.find((employee) => sameOperationalIdentifier(employeeProfileKey(employee), selected.employeeId))
  const unit = profile?.unit || selected.role
  const session = {
    ...state.session,
    ...selected,
    unit,
    unitType: unit,
    accountType: selected.role,
    needsRoleSelection: false,
  }
  const openAttendance = state.attendance.find((record) => (
    sameOperationalIdentifier(record.employeeId, selected.employeeId)
    && !record.deletedAt && !record.checkOutAt && !record.checkOut
  ))
  return {
    session,
    activeAttendanceId: openAttendance?.id || null,
    checkedInAt: openAttendance?.checkIn || openAttendance?.checkInAt || null,
    finishedShift: false,
    activeStoreId: ['store_manager', 'employee'].includes(session.role) && session.storeId
      ? session.storeId
      : state.activeStoreId,
  }
}

export const localLinkedStoreIdentity = (source, hourlyRate) => ({
  name: source.name,
  phone: source.phone,
  cccd: source.cccd,
  addressDetails: source.addressDetails,
  address: source.address,
  age: source.age,
  startDate: source.startDate || source.joinDate || today(),
  identityImages: source.identityImages,
  username: source.username,
  payBasis: 'hourly',
  salary: hourlyRate,
})
