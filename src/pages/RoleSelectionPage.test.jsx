import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RoleSelectionPage from './RoleSelectionPage'

const mocked = vi.hoisted(() => ({
  selectSessionRole: vi.fn(),
  session: null,
  settings: { avatar: 'blob:account-thumbnail' },
}))

vi.mock('../state/AppContext', () => ({
  useApp: () => ({ session: mocked.session, settings: mocked.settings, selectSessionRole: mocked.selectSessionRole }),
}))

describe('RoleSelectionPage', () => {
  afterEach(cleanup)

  beforeEach(() => {
    mocked.selectSessionRole.mockReset().mockImplementation(async (option) => ({ ok: true, account: option }))
    mocked.session = {
      role: 'business_support', employeeId: 'HTKD-01', storeId: 'BUSINESS_SUPPORT',
      name: 'Nguyễn Minh Khôi', needsRoleSelection: true,
      availableRoles: [
        { role: 'store_manager', label: 'Quản lý CH', employeeId: 'QLCH-01', storeId: 'S01' },
        { role: 'employee', label: 'Nhân viên', employeeId: 'E-STORE-01', storeId: 'S01' },
      ],
    }
  })

  it('shows all linked roles and enters the selected workspace', async () => {
    render(<MemoryRouter initialEntries={['/select-role']}><Routes>
      <Route path="/select-role" element={<RoleSelectionPage />} />
      <Route path="/store/overview" element={<h1>Không gian quản lý</h1>} />
    </Routes></MemoryRouter>)

    expect(screen.getByRole('img', { name: 'Ảnh đại diện Nguyễn Minh Khôi' }).getAttribute('src')).toBe('blob:account-thumbnail')
    const roleGroup = screen.getByRole('group', { name: 'Vai trò có thể chọn' })
    expect(roleGroup.style.getPropertyValue('--role-option-count')).toBe('2')
    const managerButton = screen.getByRole('button', { name: /^Quản lý CH Quản lý cửa hàng/u })
    expect(managerButton).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Nhân viên Điểm danh/u })).toBeTruthy()
    fireEvent.click(managerButton)

    await waitFor(() => expect(mocked.selectSessionRole).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'store_manager', employeeId: 'QLCH-01', storeId: 'S01' }),
    ))
    expect(await screen.findByRole('heading', { name: 'Không gian quản lý' })).toBeTruthy()
  })

  it('shows immediate pressed feedback and blocks duplicate role switches', async () => {
    let finishSelection
    mocked.selectSessionRole.mockImplementationOnce((option) => new Promise((resolve) => {
      finishSelection = () => resolve({ ok: false, account: option })
    }))
    render(<MemoryRouter initialEntries={['/select-role']}><Routes>
      <Route path="/select-role" element={<RoleSelectionPage />} />
    </Routes></MemoryRouter>)

    const managerButton = screen.getByRole('button', { name: /^Quản lý CH Quản lý cửa hàng/u })
    const employeeButton = screen.getByRole('button', { name: /^Nhân viên Điểm danh/u })
    fireEvent.click(managerButton)
    fireEvent.click(managerButton)

    await waitFor(() => expect(managerButton.getAttribute('aria-busy')).toBe('true'))
    expect(managerButton.getAttribute('aria-pressed')).toBe('true')
    expect(managerButton.classList.contains('is-pending')).toBe(true)
    expect(managerButton.disabled).toBe(true)
    expect(employeeButton.disabled).toBe(true)
    expect(screen.getByText('Đang mở...')).toBeTruthy()
    expect(mocked.selectSessionRole).toHaveBeenCalledTimes(1)

    finishSelection()
    await waitFor(() => expect(managerButton.disabled).toBe(false))
    expect(managerButton.classList.contains('is-pending')).toBe(false)
  })

  it('distinguishes office and store profiles even though both use the employee role', async () => {
    const office = { role: 'employee', label: 'Nhân viên văn phòng', employeeId: 'VP-01', storeId: 'OFFICE' }
    const store = { role: 'employee', label: 'Nhân viên cửa hàng', employeeId: 'CH-01', storeId: 'S01', storeName: 'Cửa hàng Tô Ngọc Vân' }
    mocked.session = { ...office, needsRoleSelection: true, availableRoles: [office, store] }
    render(<MemoryRouter initialEntries={['/select-role']}><Routes>
      <Route path="/select-role" element={<RoleSelectionPage />} />
      <Route path="/employee/home" element={<h1>Trang nhân viên</h1>} />
    </Routes></MemoryRouter>)
    expect(screen.getByRole('button', { name: /Nhân viên văn phòng Chấm công/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Nhân viên cửa hàng Cửa hàng Tô Ngọc Vân/ }))
    expect(await screen.findByRole('heading', { name: 'Trang nhân viên' })).toBeTruthy()
    expect(mocked.selectSessionRole).toHaveBeenCalledWith(store)
  })
})
