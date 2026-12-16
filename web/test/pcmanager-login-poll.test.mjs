import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

// Exercise the actual modal's login flow with controlled API responses and time.
const source = readFileSync(new URL('../src/components/AccountModal.vue', import.meta.url), 'utf8')
const flow = source.slice(source.indexOf('const pcmanagerAccountName'), source.indexOf('async function addAccount'))
const compiled = ts.transpileModule(flow, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

function harness(post, options = {}) {
  const timers = new Map()
  const emitted = []
  let nextTimer = 0
  const context = vm.createContext({
    AbortController,
    ref: value => ({ value }),
    reactive: value => value,
    computed: get => ({ get value() { return get() } }),
    props: { show: true, ...options.props },
    activeTab: { value: 'pcmanager' },
    api: { post, get: options.get },
    emit: (...args) => emitted.push(args),
    setTimeout: (callback, delay) => {
      timers.set(++nextTimer, { callback, delay })
      return nextTimer
    },
    clearTimeout: id => timers.delete(id),
    imported: 0,
  })
  vm.runInContext(`${compiled}
    ${options.importAccount ? '' : 'importPcManagerAccount = async () => { imported++ }'}
    this.login = { importPcManagerAccount, pollPcManagerLogin, startPcManagerLogin, stopPcManagerPolling, pcmanagerStage, pcmanagerBusy, pcmanagerAccountName, pcmanagerSuccess }
    pcmanagerProxyReady.value = ${options.proxyNotReady ? 'false' : 'true'}
    Object.assign(this.login, { pcmanagerError, loadPcManagerProxyOptions, retryPcManagerProxyOptions, startPcManagerLoginWhenReady, schedulePcManagerLogin,
      changePcManagerProxy, resetPcManagerLogin, startSavedPcManagerAccount, pcmanagerProxyReady, pcmanagerProxyError, pcmanagerProxyMode,
      pcmanagerProxyProfileId, pcmanagerProxyProfiles, pcmanagerStartError, pcmanagerQrImage })
  `, context)
  return {
    context,
    login: context.login,
    emitted,
    timers,
    async tick() {
      const [id, { callback }] = timers.entries().next().value
      timers.delete(id)
      callback()
      await settle()
    },
  }
}

async function settle() {
  await new Promise(resolve => setImmediate(resolve))
}

function response(status) {
  return { data: { data: { status } } }
}

test('unknown is paced, regeneration stays available, authorization is required for import', async () => {
  const statuses = ['unknown', 'scanned', 'authorized']
  let calls = 0
  const h = harness(async () => response(statuses[calls++]))
  const polling = h.login.pollPcManagerLogin('session', 0)
  await settle()
  assert.equal(calls, 1)
  assert.equal(h.login.pcmanagerStage.value, 'unknown')
  assert.equal(h.login.pcmanagerBusy.value, false)
  assert.equal(h.context.imported, 0)
  assert.equal(h.timers.values().next().value.delay, 1500)
  await h.tick()
  assert.equal(h.login.pcmanagerStage.value, 'scanned')
  assert.equal(h.context.imported, 0)
  await h.tick()
  await polling
  assert.equal(h.context.imported, 1)
  assert.equal(calls, 3)
})

test('closing cancels the retry delay and does not send another poll', async () => {
  let calls = 0
  const h = harness(async () => { calls++; return response('unknown') })
  const polling = h.login.pollPcManagerLogin('session', 0)
  await settle()
  h.login.stopPcManagerPolling()
  await polling
  assert.equal(calls, 1)
  assert.equal(h.timers.size, 0)
})

test('missing QR session clears the stale image and stops polling with an expiration message', async () => {
  for (const status of [404, 410]) {
    let calls = 0
    const h = harness(async (path, body, config) => {
      calls++
      assert.equal(config.skipErrorToast, true)
      throw { response: { status, data: { error: '二维码已失效，请重新生成' } } }
    })
    h.login.pcmanagerQrImage.value = 'stale-image'
    await h.login.pollPcManagerLogin('session', 0)
    assert.equal(calls, 1)
    assert.equal(h.login.pcmanagerStage.value, 'expired')
    assert.equal(h.login.pcmanagerQrImage.value, '')
    assert.equal(h.login.pcmanagerError.value, '二维码已失效，请重新生成')
    assert.equal(h.timers.size, 0)
    assert.equal(h.context.imported, 0)
  }
})

test('replacement ignores authorization arriving from the previous QR session', async () => {
  let resolveOld
  const ids = []
  const h = harness(async (path, body) => {
    if (path.endsWith('/create'))
      return { data: { data: { session_id: 'new', image_base64: 'data:image/jpeg;base64,test' } } }
    ids.push(body.sessionId)
    if (body.sessionId === 'old')
      return new Promise(resolve => { resolveOld = resolve })
    return response('pending')
  })
  const oldPolling = h.login.pollPcManagerLogin('old', 0)
  await h.login.startPcManagerLogin()
  resolveOld(response('authorized'))
  await oldPolling
  await settle()
  assert.deepEqual(ids, ['old', 'new'])
  assert.equal(h.context.imported, 0)
  assert.equal(h.login.pcmanagerStage.value, 'pending')
  h.login.stopPcManagerPolling()
  await settle()
})

test('temporary upstream failures retry with backoff, persistent failure stops visibly', async () => {
  let calls = 0
  const h = harness(async () => {
    calls++
    throw { response: { status: 502, data: { error: 'upstream unavailable' } } }
  })
  const polling = h.login.pollPcManagerLogin('session', 0)
  await settle()
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.equal(h.timers.values().next().value.delay, 1500 * attempt)
    await h.tick()
  }
  await polling
  assert.equal(calls, 4)
  assert.equal(h.login.pcmanagerStage.value, 'error')
  assert.equal(h.login.pcmanagerBusy.value, false)
  assert.equal(h.timers.size, 0)
})

test('proxy load failure preserves selected exit and prevents automatic or manual QR creation', async () => {
  let creates = 0
  const h = harness(async () => { creates++ }, {
    proxyNotReady: true,
    props: { editData: { id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a' } },
    get: async () => { throw new Error('network unavailable') },
  })
  h.login.pcmanagerProxyMode.value = 'static'
  h.login.pcmanagerProxyProfileId.value = 7
  await h.login.loadPcManagerProxyOptions()
  await h.login.startPcManagerLoginWhenReady(0)
  await h.login.startPcManagerLogin()
  assert.equal(creates, 0)
  assert.equal(h.login.pcmanagerProxyMode.value, 'static')
  assert.equal(h.login.pcmanagerProxyProfileId.value, 7)
  assert.equal(h.login.pcmanagerProxyReady.value, false)
  assert.match(h.login.pcmanagerProxyError.value, /network/)
})

test('successful settings retry restores saved static exit before QR is generated', async () => {
  let resolveSettings
  let createBody
  const h = harness(async (path, body) => {
    if (path.endsWith('/create')) {
      createBody = body
      return { data: { data: { session_id: 'new', image_base64: 'data:image/png;base64,qr' } } }
    }
    return response('pending')
  }, {
    proxyNotReady: true,
    props: { editData: { id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a' } },
    get: async path => path.includes('proxy-profiles')
      ? { data: { ok: true, data: [{ id: 7 }] } }
      : new Promise(resolve => { resolveSettings = resolve }),
  })
  const retry = h.login.retryPcManagerProxyOptions()
  await settle()
  assert.equal(createBody, undefined)
  resolveSettings({ data: { ok: true, data: { mode: 'static', proxy_profile_id: 7 } } })
  await retry
  await settle()
  assert.equal(createBody.proxyMode, 'static')
  assert.equal(createBody.proxyProfileId, 7)
  h.login.resetPcManagerLogin()
})

test('changing proxy invalidates old QR and coalesces changes into one new QR', async () => {
  const created = []
  let oldResolve
  const h = harness(async (path, body) => {
    if (path.endsWith('/create')) {
      created.push(body)
      return { data: { data: { session_id: 'new', image_base64: 'new-image' } } }
    }
    if (body.sessionId === 'old') return new Promise(resolve => { oldResolve = resolve })
    return response('pending')
  })
  const polling = h.login.pollPcManagerLogin('old', 0)
  h.login.pcmanagerQrImage.value = 'old-image'
  h.login.pcmanagerProxyMode.value = 'static'
  h.login.changePcManagerProxy()
  assert.equal(h.login.pcmanagerQrImage.value, '')
  h.login.pcmanagerProxyProfileId.value = 7
  h.login.changePcManagerProxy()
  oldResolve(response('authorized'))
  await polling
  await h.tick()
  assert.equal(created.length, 1)
  assert.equal(created[0].proxyProfileId, 7)
  assert.equal(h.context.imported, 0)
  h.login.resetPcManagerLogin()
})

test('accepted startup is not reported online until actual connection; failure retries without saving again', async () => {
  let status = 'starting'
  let starts = 0
  const h = harness(async path => {
    assert.match(path, /\/start$/)
    starts++
    return { data: { ok: true } }
  }, { get: async () => ({ data: { ok: true, data: { state: status, connected: status === 'online', error: status === 'failed' ? 'proxy unavailable' : '' } } }) })
  h.login.pcmanagerSuccess.value = { accountId: '1', name: 'A', isUpdate: true, status: 'saved' }
  const starting = h.login.startSavedPcManagerAccount()
  await settle()
  assert.equal(h.login.pcmanagerSuccess.value.status, 'starting')
  status = 'failed'
  await h.tick()
  await starting
  assert.equal(h.login.pcmanagerSuccess.value.status, 'failed')
  assert.match(h.login.pcmanagerStartError.value, /proxy unavailable/)
  status = 'online'
  await h.login.startSavedPcManagerAccount()
  assert.equal(starts, 2)
  assert.equal(h.login.pcmanagerSuccess.value.status, 'online')
})

test('closing cancels runtime polling without sending another startup or status request', async () => {
  let statuses = 0
  const h = harness(async () => ({ data: { ok: true } }), {
    get: async () => { statuses++; return { data: { ok: true, data: { state: 'starting' } } } },
  })
  h.login.pcmanagerSuccess.value = { accountId: '1', status: 'saved' }
  const starting = h.login.startSavedPcManagerAccount()
  await settle()
  h.login.resetPcManagerLogin()
  await starting
  assert.equal(statuses, 1)
  assert.equal(h.timers.size, 0)
})

test('confirmed scan binds through the server route and waits for the real game connection', async () => {
  const calls = []
  const h = harness(async (path, body) => {
    calls.push([path, body])
    if (path === '/api/pcmanager/qr/confirm')
      return { data: { ok: true, data: { id: '2', name: 'B', isUpdate: false } } }
    throw new Error(`unexpected POST ${path}`)
  }, {
    importAccount: true,
    props: { editData: { id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'ref-a' } },
    get: async path => ({ data: { ok: true, data: { state: 'online', connected: true } } }),
  })
  h.login.pcmanagerAccountName.value = 'A remark'
  await h.login.importPcManagerAccount('session-1', 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], '/api/pcmanager/qr/confirm')
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0][1])), { sessionId: 'session-1', accountId: '1', name: 'A remark' })
  assert.equal(h.login.pcmanagerSuccess.value.accountId, '2')
  assert.equal(h.login.pcmanagerSuccess.value.isUpdate, false)
  assert.equal(h.login.pcmanagerSuccess.value.status, 'online')
  assert(h.emitted.some(([event, accountId]) => event === 'refresh' && accountId === '2'))
})

