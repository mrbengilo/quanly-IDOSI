import { employeeProfileKey } from '../domain/employeeAccountIdentity'
import { canonicalEmployeeStatus, EMPLOYEE_STATUS } from '../domain/employeeStatus'
import { sameOperationalIdentifier } from '../utils'

export const localRoleOptionsForSession = ({ employees = [], stores = [] }, session) => {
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
