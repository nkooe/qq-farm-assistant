import type { Page } from '@playwright/test'
import { expect, test } from '@playwright/test'

async function mockApi(page: Page) {
  const requests: Array<{ path: string, body?: any }> = []
  page.on('request', (request) => {
    let body: any
    try { body = request.postDataJSON() }
    catch {}
    requests.push({ path: new URL(request.url()).pathname, body })
  })
  await page.addInitScript(() => {
    localStorage.setItem('ui_theme:1000', matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  })
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: { ok: true, data: {} } }))
  await page.route('**/api/accounts', route => route.fulfill({ json: { ok: true, data: { accounts: [] } } }))
  await page.route('**/api/pcmanager/proxy-profiles', route => route.fulfill({ json: { ok: true, data: [] } }))
  await page.route('**/api/pcmanager/qr/create', route => route.fulfill({ json: { ok: true, data: {
    session_id: 'pcmanager-session',
    image_base64: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  } } }))
  let polls = 0
  await page.route('**/api/pcmanager/qr/poll', route => route.fulfill({ json: { ok: true, data: { status: polls++ === 0 ? 'pending' : 'authorized' } } }))
  await page.route('**/api/pcmanager/qr/confirm', route => route.fulfill({ json: { ok: true, data: {
    id: 'pcmanager-new', name: '电脑管家账号', isUpdate: false,
  } } }))
  await page.route('**/api/accounts/pcmanager-new/runtime', route => route.fulfill({ json: { ok: true, data: {
    state: 'online', connected: true,
  } } }))
  return requests
}

test('computer manager scan confirms on the server and reports the real game status', async ({ page }) => {
  const requests = await mockApi(page)
  await page.goto('/test/browser/accounts.html')
  await page.getByRole('button', { name: '添加账号', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加账号' })
  await dialog.getByRole('tab', { name: '电脑管家扫码' }).click()
  await expect(dialog.getByAltText('电脑管家微信登录二维码')).toBeVisible()
  await expect(dialog.getByRole('status')).toHaveText('添加成功，已上线')
  await expect(dialog.getByText('电脑管家账号', { exact: true })).toBeVisible()

  const confirm = requests.find(request => request.path === '/api/pcmanager/qr/confirm')
  expect(confirm?.body).toEqual({ sessionId: 'pcmanager-session', name: '' })
  expect(requests.some(request => request.path.includes('get-code'))).toBe(false)
  expect(requests.some(request => request.path === '/api/accounts/pcmanager-new/runtime')).toBe(true)
  await expect(page.getByRole('button', { name: '完成', exact: true })).toBeVisible()
})

test('expired scan hides the invalid QR and allows generating a new session', async ({ page }) => {
  const requests = await mockApi(page)
  await page.route('**/api/pcmanager/qr/poll', route => route.fulfill({
    status: 410, json: { ok: false, error: '二维码已失效，请重新生成' },
  }))
  await page.goto('/test/browser/accounts.html')
  await page.getByRole('button', { name: '添加账号', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加账号' })
  await dialog.getByRole('tab', { name: '电脑管家扫码' }).click()
  await expect(dialog.getByText('二维码已失效，请重新生成', { exact: true })).toBeVisible()
  await expect(dialog.getByAltText('电脑管家微信登录二维码')).toHaveCount(0)
  expect(requests.filter(request => request.path === '/api/pcmanager/qr/poll')).toHaveLength(1)

  await page.route('**/api/pcmanager/qr/poll', route => route.fulfill({ json: { ok: true, data: { status: 'pending' } } }))
  await dialog.getByRole('button', { name: '重新生成', exact: true }).click()
  await expect(dialog.getByAltText('电脑管家微信登录二维码')).toBeVisible()
  await expect(dialog.getByText('二维码已失效，请重新生成', { exact: true })).toHaveCount(0)
  expect(requests.filter(request => request.path === '/api/pcmanager/qr/create')).toHaveLength(2)
  expect(requests.some(request => request.path === '/api/pcmanager/qr/confirm')).toBe(false)
})
