/* eslint-disable no-new-func, test/no-import-node-test */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { createPinia, setActivePinia } = require('pinia')
const ts = require('typescript')

function compile(filename) {
  return ts.transpileModule(readFileSync(new URL(filename, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
}
const utils = {}
new Function('exports', compile('../src/utils/panel-update.ts'))(utils)

function harness(t, manifest = async () => ({ ok: true, json: async () => ({ buildId: 'new-build' }) })) {
  setActivePinia(createPinia())
  const exports = {}
  const storage = new Map()
  let reloads = 0
  let reads = 0
  const window = new EventTarget()
  window.location = { reload() {
    reloads++
  } }
  const document = new EventTarget()
  document.visibilityState = 'visible'
  const sessionStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) }
  new Function('exports', 'require', '__WEB_BUILD_ID__', 'window', 'document', 'sessionStorage', 'fetch', compile('../src/stores/app-update.ts'))(
    exports,
    key => key === '@/utils/panel-update' ? utils : require(key),
    'old-build',
    window,
    document,
    sessionStorage,
    async (...args) => {
      reads++
      return manifest(...args)
    },
  )
  const store = exports.useAppUpdateStore()
  t.after(() => {
    store.stopMonitoring()
    store.$dispose()
  })
  return { store, window, storage, reloads: () => reloads, reads: () => reads }
}

test('new build reloads once per session and unchanged or development manifests do nothing', (t) => {
  const h = harness(t)
  assert.equal(h.store.observeBuildId('old-build'), 'none')
  assert.equal(h.store.observeBuildId('dev'), 'none')
  assert.equal(h.store.observeBuildId('new-build'), 'auto_reload')
  assert.equal(h.reloads(), 1)
  assert.equal(h.store.observeBuildId('new-build'), 'prompt_refresh')
  assert.equal(h.reloads(), 1)
  assert.equal(h.store.updatePromptVisible, true)
})

test('unsaved edit guards defer reload and explicit refresh applies the pending build', (t) => {
  const h = harness(t)
  const guard = Symbol('ranch-edit')
  h.store.setEditGuard(guard, true)
  assert.equal(h.store.observeBuildId('new-build'), 'prompt_refresh')
  assert.equal(h.reloads(), 0)
  h.store.applyPendingUpdate()
  assert.equal(h.reloads(), 1)
  h.store.removeEditGuard(guard)
  assert.equal(h.store.hasUnsavedEdits, false)
})

test('version checks coalesce in-flight requests and unavailable manifests do not trigger reload loops', async (t) => {
  let finish
  const h = harness(t, () => new Promise((resolve) => {
    finish = resolve
  }))
  const first = h.store.checkVersionNow()
  const second = h.store.checkVersionNow()
  assert.equal(h.reads(), 1)
  finish({ ok: false, status: 503 })
  await Promise.all([first, second])
  assert.equal(h.reloads(), 0)
  assert.equal(h.store.updatePromptVisible, false)
})

test('failed lazy chunks always expose a refresh action even when version fetch fails', async (t) => {
  const h = harness(t, async () => {
    throw new Error('network unavailable')
  })
  h.store.startMonitoring()
  const event = new Event('vite:preloadError', { cancelable: true })
  h.window.dispatchEvent(event)
  await h.store.checkVersionNow()
  assert.equal(event.defaultPrevented, true)
  assert.equal(h.store.updatePromptVisible, true)
  assert.equal(h.reloads(), 0)
})

test('cancellation and game API errors are distinct from backend connectivity failures', () => {
  assert.equal(utils.isTransientNetworkError({ code: 'ERR_CANCELED', request: {} }), false)
  assert.equal(utils.isTransientNetworkError({ response: { status: 500 } }), false)
  assert.equal(utils.isTransientNetworkError({ response: { status: 503 } }), true)
  assert.equal(utils.isTransientNetworkError({ request: {} }), true)
})
