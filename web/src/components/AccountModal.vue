<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import api from '@/api'
import QqScanLogin from '@/components/QqScanLogin.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseTextarea from '@/components/ui/BaseTextarea.vue'
import ModalOverlay from '@/components/ui/ModalOverlay.vue'

const props = defineProps<{
  show: boolean
  editData?: any
  // 打开时默认选中的登录方式
  defaultTab?: 'manual' | 'pcmanager' | 'qq'
  // 更新已有电脑管家账号时，禁止扫码后误新增其他微信身份
  pcmanagerUpdateOnly?: boolean
}>()

const emit = defineEmits(['close', 'saved', 'refresh'])
const CODE_QUERY_RE = /[?&]code=([^&]+)/i

type AccountTab = 'manual' | 'pcmanager' | 'qq'
type PcManagerLoginStage = 'idle' | 'creating' | 'pending' | 'scanned' | 'unknown' | 'authorized' | 'importing' | 'starting' | 'success' | 'expired' | 'error'
type PcManagerStartStatus = 'saved' | 'starting' | 'online' | 'failed' | 'reconnecting' | 'unconfirmed'

interface PcManagerProxyProfile {
  id: number
  name: string
  protocol?: 'http-connect' | 'socks5'
  host?: string
  port?: number
  redacted?: boolean
}

const activeTab = ref<AccountTab>('manual')
const loading = ref(false)
const errorMessage = ref('')
const pcmanagerAccountName = ref('')
const pcmanagerStage = ref<PcManagerLoginStage>('idle')
const pcmanagerQrImage = ref('')
const pcmanagerError = ref('')
const pcmanagerPollErrCode = ref<number | null>(null)
const pcmanagerSuccess = ref<{ accountId: string, name: string, isUpdate: boolean, status: PcManagerStartStatus } | null>(null)
const pcmanagerStartError = ref('')
const pcmanagerProxyProfiles = ref<PcManagerProxyProfile[]>([])
const pcmanagerProxyMode = ref<'direct' | 'static'>('direct')
const pcmanagerProxyProfileId = ref<number | null>(null)
const pcmanagerProxyLoading = ref(false)
const pcmanagerProxyReady = ref(false)
const pcmanagerProxyError = ref('')
let pcmanagerPollVersion = 0
let pcmanagerPollController: AbortController | null = null
let pcmanagerSessionId = ''
let pcmanagerProxyLoadVersion = 0
let pcmanagerAutoStartVersion = 0
let pcmanagerProxyOptionsReady: Promise<void> = Promise.resolve()
let pcmanagerCreateController: AbortController | null = null
let pcmanagerRuntimeController: AbortController | null = null
let pcmanagerProxyChangeTimer: ReturnType<typeof setTimeout> | null = null

const form = reactive({
  name: '',
  code: '',
  platform: 'qq' as 'qq' | 'wx',
})

const pcmanagerStatusText = computed(() => {
  const labels: Record<PcManagerLoginStage, string> = {
    idle: '准备扫码',
    creating: '正在生成二维码',
    pending: '请使用微信扫码',
    scanned: '已扫码，请在手机确认',
    unknown: pcmanagerPollErrCode.value === null
      ? '状态查询中…'
      : `状态查询中（${pcmanagerPollErrCode.value}）`,
    authorized: '授权成功，正在获取账号',
    importing: '正在保存账号',
    starting: '账号已保存，正在连接游戏',
    success: '游戏已上线',
    expired: '二维码已失效',
    error: '扫码登录失败',
  }
  return labels[pcmanagerStage.value]
})

const pcmanagerBusy = computed(() => ['creating', 'authorized', 'importing', 'starting'].includes(pcmanagerStage.value))
const pcmanagerProxyLocked = computed(() => ['authorized', 'importing', 'starting'].includes(pcmanagerStage.value))
const pcmanagerResultTitle = computed(() => {
  const action = pcmanagerSuccess.value?.isUpdate ? '更新' : '添加'
  const labels: Record<PcManagerStartStatus, string> = {
    saved: `${action}成功，等待启动`,
    starting: `${action}成功，正在启动`,
    online: `${action}成功，已上线`,
    failed: `${action}成功，启动失败`,
    reconnecting: `${action}成功，等待重连`,
    unconfirmed: `${action}成功，状态待确认`,
  }
  return labels[pcmanagerSuccess.value?.status || 'saved']
})
const pcmanagerResultStyle = computed(() => {
  switch (pcmanagerSuccess.value?.status) {
    case 'online': return { background: 'rgba(22, 163, 74, 0.12)', color: '#16a34a' }
    case 'failed': return { background: 'rgba(220, 38, 38, 0.12)', color: '#dc2626' }
    case 'starting': return { background: 'rgba(37, 99, 235, 0.12)', color: '#2563eb' }
    default: return { background: 'rgba(217, 119, 6, 0.12)', color: '#d97706' }
  }
})

function getRequestError(error: any, fallback: string) {
  return String(error?.response?.data?.error || error?.response?.data?.message || error?.message || fallback)
}

function stopPcManagerPolling() {
  pcmanagerPollVersion += 1
  pcmanagerPollController?.abort()
  pcmanagerPollController = null
}

function resetPcManagerLogin() {
  const sessionId = pcmanagerSessionId
  pcmanagerSessionId = ''
  if (sessionId)
    void api.post('/api/pcmanager/qr/cancel', { sessionId }, { skipErrorToast: true } as any).catch(() => {})
  if (pcmanagerProxyChangeTimer !== null)
    clearTimeout(pcmanagerProxyChangeTimer)
  pcmanagerProxyChangeTimer = null
  pcmanagerCreateController?.abort()
  pcmanagerRuntimeController?.abort()
  pcmanagerAutoStartVersion += 1
  stopPcManagerPolling()
  pcmanagerStage.value = 'idle'
  pcmanagerQrImage.value = ''
  pcmanagerError.value = ''
  pcmanagerPollErrCode.value = null
  pcmanagerSuccess.value = null
  pcmanagerStartError.value = ''
}

async function loadPcManagerProxyOptions() {
  const version = ++pcmanagerProxyLoadVersion
  pcmanagerProxyLoading.value = true
  pcmanagerProxyReady.value = false
  pcmanagerProxyError.value = ''
  try {
    const response = await api.get('/api/pcmanager/proxy-profiles')
    if (version !== pcmanagerProxyLoadVersion)
      return
    if (response.data?.ok === false || !Array.isArray(response.data?.data))
      throw new Error('代理配置列表读取失败')
    let mode: 'direct' | 'static' = 'direct'
    let profileId: number | null = null
    if (props.editData?.id && props.editData?.loginType === 'pcmanager') {
      const settingResponse = await api.get('/api/pcmanager/account-proxy', { params: { accountId: String(props.editData.id) } })
      if (version !== pcmanagerProxyLoadVersion)
        return
      const setting = settingResponse.data?.data || {}
      if (settingResponse.data?.ok === false || !['direct', 'static'].includes(setting.mode))
        throw new Error('账号代理设置读取失败')
      mode = setting.mode
      profileId = Number(setting.proxy_profile_id) || null
    }
    pcmanagerProxyProfiles.value = response.data.data
    pcmanagerProxyMode.value = mode
    pcmanagerProxyProfileId.value = profileId
    pcmanagerProxyReady.value = true
  }
  catch (error: any) {
    if (version !== pcmanagerProxyLoadVersion)
      return
    pcmanagerProxyError.value = getRequestError(error, '代理加载失败，请重试')
  }
  finally {
    if (version === pcmanagerProxyLoadVersion)
      pcmanagerProxyLoading.value = false
  }
}

async function startPcManagerLoginWhenReady(version: number) {
  await pcmanagerProxyOptionsReady
  if (version !== pcmanagerAutoStartVersion || !props.show || activeTab.value !== 'pcmanager' || pcmanagerStage.value !== 'idle' || !pcmanagerProxyReady.value)
    return
  void startPcManagerLogin()
}

function schedulePcManagerLogin() {
  void startPcManagerLoginWhenReady(pcmanagerAutoStartVersion)
}

async function retryPcManagerProxyOptions() {
  pcmanagerProxyOptionsReady = loadPcManagerProxyOptions()
  await pcmanagerProxyOptionsReady
  schedulePcManagerLogin()
}

function changePcManagerProxy() {
  if (pcmanagerProxyLocked.value || !pcmanagerProxyReady.value)
    return
  resetPcManagerLogin()
  pcmanagerProxyChangeTimer = setTimeout(() => {
    pcmanagerProxyChangeTimer = null
    schedulePcManagerLogin()
  }, 300)
}

function waitPcManagerRetry(signal: AbortSignal, delay: number) {
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout>
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, delay)
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted)
      finish()
  })
}

async function startSavedPcManagerAccount(version = pcmanagerPollVersion, requestStart = true) {
  const saved = pcmanagerSuccess.value
  if (!saved || saved.status === 'starting')
    return
  pcmanagerRuntimeController?.abort()
  const controller = new AbortController()
  pcmanagerRuntimeController = controller
  saved.status = 'starting'
  pcmanagerStage.value = 'starting'
  pcmanagerStartError.value = ''
  const finish = (status: PcManagerStartStatus, error = '') => {
    saved.status = status
    pcmanagerStage.value = status === 'online' ? 'success' : 'error'
    pcmanagerStartError.value = error
    emit('refresh', saved.accountId)
  }
  try {
    if (requestStart) {
      try {
        const response = await api.post(`/api/accounts/${encodeURIComponent(saved.accountId)}/start`, {}, { timeout: 15000, signal: controller.signal })
        if (controller.signal.aborted || version !== pcmanagerPollVersion)
          return
        if (response.data?.ok !== true) {
          finish('failed', response.data?.error || '启动请求失败')
          return
        }
      }
      catch (error: any) {
        if (controller.signal.aborted || version !== pcmanagerPollVersion)
          return
        if (error?.response || !error?.request) {
          finish('failed', getRequestError(error, '启动请求失败'))
          return
        }
        // A lost response does not cancel an accepted background startup.
      }
    }
    const deadline = Date.now() + 90000
    while (true) {
      if (controller.signal.aborted || version !== pcmanagerPollVersion || !props.show)
        return
      try {
        const { data } = await api.get(`/api/accounts/${encodeURIComponent(saved.accountId)}/runtime`, { timeout: 8000, signal: controller.signal })
        if (controller.signal.aborted || version !== pcmanagerPollVersion)
          return
        if (data?.ok !== true)
          throw new Error(data?.error || '无法读取启动状态')
        const runtime = data.data || {}
        if (runtime.connected === true) {
          finish('online')
          return
        }
        if (['failed', 'stopped'].includes(runtime.state)) {
          finish('failed', runtime.error || (runtime.state === 'stopped' ? '启动已停止' : '启动失败'))
          return
        }
        if (runtime.state === 'reconnecting') {
          finish('reconnecting', runtime.error)
          return
        }
      }
      catch (error: any) {
        if (error?.code === 'ERR_CANCELED' || controller.signal.aborted)
          return
        // Transport failures may hide a successful background startup. Recheck
        // until the bounded deadline rather than claiming the account is online.
        if (error?.response || !error?.request)
          throw error
      }
      if (Date.now() >= deadline) {
        finish('unconfirmed', '连接超时，请在账号列表查看')
        return
      }
      await waitPcManagerRetry(controller.signal, 2000)
    }
  }
  catch (error: any) {
    if (controller.signal.aborted || version !== pcmanagerPollVersion)
      return
    finish('unconfirmed', getRequestError(error, '启动状态查询失败'))
  }
}

async function importPcManagerAccount(sessionId: string, version: number) {
  if (version !== pcmanagerPollVersion)
    return
  pcmanagerStage.value = 'authorized'
  pcmanagerStage.value = 'importing'
  const confirmResponse = await api.post('/api/pcmanager/qr/confirm', {
    sessionId,
    accountId: props.editData?.id ? String(props.editData.id) : undefined,
    name: pcmanagerAccountName.value.trim(),
  }, { timeout: 90000, skipErrorToast: true } as any)
  if (version !== pcmanagerPollVersion)
    return
  const result = confirmResponse.data?.data || {}
  const accountId = String(result.id || '')
  if (!accountId)
    throw new Error(confirmResponse.data?.error || '电脑管家账号保存失败')
  pcmanagerSessionId = ''

  pcmanagerSuccess.value = {
    accountId,
    name: String(result.name || pcmanagerAccountName.value || props.editData?.name || '电脑管家账号'),
    isUpdate: result.isUpdate === true,
    status: 'saved',
  }
  pcmanagerQrImage.value = ''
  emit('refresh', accountId)
  // The server saved the account and queued startup after obtaining a fresh code.
  await startSavedPcManagerAccount(version, false)
}

async function pollPcManagerLogin(sessionId: string, version: number) {
  let failures = 0
  while (true) {
    if (version !== pcmanagerPollVersion || !props.show || activeTab.value !== 'pcmanager')
      return

    const controller = new AbortController()
    pcmanagerPollController = controller
    try {
      const response = await api.post('/api/pcmanager/qr/poll', { sessionId }, {
        timeout: 70000,
        signal: controller.signal,
        skipErrorToast: true,
      } as any)
      if (version !== pcmanagerPollVersion)
        return
      failures = 0
      pcmanagerError.value = ''

      const status = String(response.data?.data?.status || 'unknown')
      const rawErrCode = response.data?.data?.errcode
      pcmanagerPollErrCode.value = typeof rawErrCode === 'number' ? rawErrCode : null
      if (status === 'authorized' || status === 'confirmed') {
        await importPcManagerAccount(sessionId, version)
        return
      }
      if (status === 'expired' || status === 'cancelled') {
        pcmanagerStage.value = 'expired'
        pcmanagerQrImage.value = ''
        pcmanagerSessionId = ''
        pcmanagerError.value = status === 'cancelled' ? '已在手机端取消，请重新生成二维码' : '微信确认二维码已过期，请重新生成'
        return
      }
      pcmanagerStage.value = status === 'scanned' ? 'scanned' : status === 'pending' ? 'pending' : 'unknown'
    }
    catch (error: any) {
      if (error?.code === 'ERR_CANCELED' || version !== pcmanagerPollVersion)
        return
      if ([404, 410].includes(error?.response?.status)) {
        pcmanagerStage.value = 'expired'
        pcmanagerQrImage.value = ''
        pcmanagerSessionId = ''
        pcmanagerError.value = '二维码已失效，请重新生成'
        return
      }
      const transient = !error?.response || error.response.status >= 500
      if (!['authorized', 'importing'].includes(pcmanagerStage.value) && transient && ++failures <= 3) {
        pcmanagerStage.value = 'unknown'
        pcmanagerPollErrCode.value = null
      }
      else {
        pcmanagerStage.value = 'error'
        pcmanagerError.value = getRequestError(error, '查询扫码状态失败，请重试')
        return
      }
    }
    // Long polls can also return immediately; pace retries and cancel the delay
    // when closing the modal or replacing the QR session.
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>
      const finish = () => {
        clearTimeout(timer)
        controller.signal.removeEventListener('abort', finish)
        resolve()
      }
      timer = setTimeout(finish, 1500 * Math.max(1, failures))
      controller.signal.addEventListener('abort', finish, { once: true })
      if (controller.signal.aborted)
        finish()
    })
  }
}

async function startPcManagerLogin() {
  if (!pcmanagerProxyReady.value || pcmanagerProxyLoading.value)
    return
  if (pcmanagerProxyMode.value === 'static' && !pcmanagerProxyProfileId.value) {
    pcmanagerStage.value = 'error'
    pcmanagerError.value = '请选择静态代理配置后再生成二维码'
    return
  }
  resetPcManagerLogin()
  pcmanagerStage.value = 'creating'
  const controller = new AbortController()
  pcmanagerCreateController = controller
  const version = pcmanagerPollVersion
  try {
    const response = await api.post('/api/pcmanager/qr/create', {
      proxyMode: pcmanagerProxyMode.value,
      proxyProfileId: pcmanagerProxyMode.value === 'static' ? pcmanagerProxyProfileId.value : null,
      accountId: props.editData?.id ? String(props.editData.id) : undefined,
    }, { timeout: 60000, signal: controller.signal, skipErrorToast: true } as any)
    const sessionId = String(response.data?.data?.session_id || '').trim()
    const image = String(response.data?.data?.image_base64 || '').trim()
    if (!sessionId || !image)
      throw new Error('电脑管家未返回有效二维码')
    if (version !== pcmanagerPollVersion)
      return
    pcmanagerSessionId = sessionId
    pcmanagerQrImage.value = image
    pcmanagerStage.value = 'pending'
    void pollPcManagerLogin(sessionId, version)
  }
  catch (error: any) {
    if (error?.code === 'ERR_CANCELED' || version !== pcmanagerPollVersion)
      return
    pcmanagerStage.value = 'error'
    pcmanagerError.value = getRequestError(error, '生成电脑管家二维码失败，请确认服务已启动')
  }
}

async function addAccount(data: any) {
  loading.value = true
  errorMessage.value = ''
  try {
    const res = await api.post('/api/accounts', data)
    if (res.data.ok) {
      emit('saved')
      close()
    }
    else {
      errorMessage.value = `保存失败: ${res.data.error}`
    }
  }
  catch (e: any) {
    errorMessage.value = `保存失败: ${e.response?.data?.error || e.message}`
  }
  finally {
    loading.value = false
  }
}

async function submitManual() {
  errorMessage.value = ''
  if (!form.code) {
    errorMessage.value = '请输入 Code'
    return
  }

  let code = form.code.trim()
  const match = code.match(CODE_QUERY_RE)
  if (match && match[1]) {
    code = decodeURIComponent(match[1])
    form.code = code
  }

  let payload: any = {}
  if (props.editData) {
    const onlyNameChanged = form.name !== props.editData.name
      && form.code === (props.editData.code || '')
      && form.platform === (props.editData.platform || 'qq')

    if (onlyNameChanged) {
      payload = { id: props.editData.id, name: form.name }
    }
    else {
      payload = {
        id: props.editData.id,
        name: form.name,
        code,
        platform: form.platform,
        loginType: 'manual',
      }
    }
  }
  else {
    payload = {
      name: form.name,
      code,
      platform: form.platform,
      loginType: 'manual',
    }
  }

  await addAccount(payload)
}

function close() {
  resetPcManagerLogin()
  emit('close')
}

watch(() => props.show, (newVal) => {
  if (newVal) {
    errorMessage.value = ''
    pcmanagerAccountName.value = props.editData?.name || ''
    resetPcManagerLogin()
    pcmanagerProxyOptionsReady = loadPcManagerProxyOptions()
    form.name = props.editData?.name || ''
    form.code = props.editData?.code || ''
    form.platform = props.editData?.platform || 'qq'
    activeTab.value = props.defaultTab || (props.editData?.loginType === 'pcmanager' ? 'pcmanager' : 'manual')
    if (activeTab.value === 'pcmanager')
      schedulePcManagerLogin()
  }
  else {
    resetPcManagerLogin()
  }
})

watch(activeTab, (tab) => {
  if (tab === 'pcmanager')
    schedulePcManagerLogin()
  else
    resetPcManagerLogin()
})

onBeforeUnmount(() => {
  resetPcManagerLogin()
  pcmanagerProxyLoadVersion += 1
})
</script>

<template>
  <ModalOverlay :show="show" :title="editData ? '编辑账号' : '添加账号'" :busy="loading" @close="close">
    <div class="ui-dialog-panel max-w-md w-full">
      <div class="flex items-center justify-between border-b p-4" :style="{ borderColor: 'color-mix(in srgb, var(--theme-text) 10%, transparent)' }">
        <h3 class="text-lg font-semibold" :style="{ color: 'var(--theme-text)' }">
          {{ editData ? '编辑账号' : '添加账号' }}
        </h3>
        <BaseButton variant="ghost" class="!h-11 !w-11 !p-0" title="关闭账号窗口" @click="close">
          <div class="i-carbon-close text-xl" :style="{ color: 'var(--theme-text)' }" />
        </BaseButton>
      </div>

      <div class="ui-dialog-body">
        <div v-if="errorMessage" class="mb-4 rounded p-3 text-sm" :style="{ background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444' }">
          {{ errorMessage }}
        </div>

        <div class="mb-4 flex border-b" role="tablist" aria-label="账号登录方式" :style="{ borderColor: 'color-mix(in srgb, var(--theme-text) 10%, transparent)' }">
          <button
            type="button"
            role="tab"
            :aria-selected="activeTab === 'manual'"
            class="min-h-11 flex-1 whitespace-nowrap px-1 text-center text-xs font-medium transition-colors sm:text-sm"
            :class="activeTab === 'manual' ? 'border-b-2' : 'opacity-60'"
            :style="{
              color: activeTab === 'manual' ? 'var(--theme-primary)' : 'var(--theme-text)',
              borderColor: 'var(--theme-primary)',
            }"
            @click="activeTab = 'manual'"
          >
            手动填码
          </button>
          <button
            v-if="!editData"
            type="button"
            role="tab"
            :aria-selected="activeTab === 'qq'"
            class="min-h-11 flex-1 whitespace-nowrap px-1 text-center text-xs font-medium transition-colors sm:text-sm"
            :class="activeTab === 'qq' ? 'border-b-2' : 'opacity-60'"
            :style="{ color: activeTab === 'qq' ? 'var(--theme-primary)' : 'var(--theme-text)', borderColor: 'var(--theme-primary)' }"
            @click="activeTab = 'qq'"
          >
            QQ 扫码登录
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="activeTab === 'pcmanager'"
            class="min-h-11 flex-1 whitespace-nowrap px-1 text-center text-xs font-medium transition-colors sm:text-sm"
            :class="activeTab === 'pcmanager' ? 'border-b-2' : 'opacity-60'"
            :style="{
              color: activeTab === 'pcmanager' ? 'var(--theme-primary)' : 'var(--theme-text)',
              borderColor: 'var(--theme-primary)',
            }"
            @click="activeTab = 'pcmanager'"
          >
            电脑管家扫码
          </button>
        </div>

        <QqScanLogin v-if="show && activeTab === 'qq' && !editData" @saved="(accountId: string) => emit('refresh', accountId)" @close="close" />

        <div v-if="activeTab === 'pcmanager'" class="space-y-4">
          <template v-if="pcmanagerSuccess">
            <div class="flex flex-col items-center gap-3 py-4">
              <div class="h-16 w-16 flex items-center justify-center rounded-full" :style="pcmanagerResultStyle" aria-hidden="true">
                <span class="text-4xl" :class="pcmanagerSuccess.status === 'online' ? 'i-carbon-checkmark-filled' : pcmanagerSuccess.status === 'starting' ? 'i-svg-spinners-ring-resize animate-spin' : 'i-carbon-warning-alt-filled'" />
              </div>
              <div class="text-center">
                <div role="status" aria-live="polite" class="text-base font-semibold" :style="{ color: 'var(--theme-text)' }">
                  {{ pcmanagerResultTitle }}
                </div>
                <div class="mt-1 break-all text-sm opacity-70" :style="{ color: 'var(--theme-text)' }">
                  {{ pcmanagerSuccess.name }}
                </div>
              </div>
            </div>

            <div v-if="pcmanagerStartError" role="alert" class="rounded-lg p-3 text-sm" :style="pcmanagerResultStyle">
              原因：{{ pcmanagerStartError }}
            </div>

            <div class="flex flex-wrap justify-end gap-2 pt-1">
              <BaseButton v-if="pcmanagerSuccess.status !== 'online'" variant="primary" :loading="pcmanagerSuccess.status === 'starting'" @click="startSavedPcManagerAccount(pcmanagerPollVersion, pcmanagerSuccess.status !== 'unconfirmed')">
                {{ pcmanagerSuccess.status === 'starting' ? '正在连接游戏' : pcmanagerSuccess.status === 'unconfirmed' ? '刷新状态' : pcmanagerSuccess.status === 'reconnecting' ? '立即重试' : '重试启动' }}
              </BaseButton>
              <BaseButton :variant="pcmanagerSuccess.status === 'online' ? 'primary' : 'outline'" @click="close">
                {{ pcmanagerSuccess.status === 'online' ? '完成' : pcmanagerSuccess.status === 'starting' ? '关闭（后台继续启动）' : '关闭' }}
              </BaseButton>
            </div>
          </template>

          <template v-else>
            <div
              v-if="pcmanagerUpdateOnly"
              class="border border-blue-200 rounded-lg bg-blue-50 px-3 py-2 text-xs text-blue-800 leading-5 dark:border-blue-800 dark:bg-blue-900/20 dark:text-blue-200"
            >
              请用原微信扫码。
            </div>
            <BaseInput
              v-model="pcmanagerAccountName"
              label="账号备注（可选）"
              placeholder="留空则使用微信昵称"
              :disabled="pcmanagerProxyLocked"
            />

            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label class="block">
                <span class="mb-1.5 block text-sm font-medium" :style="{ color: 'var(--theme-text)' }">连接模式</span>
                <select
                  v-model="pcmanagerProxyMode"
                  :disabled="pcmanagerProxyLoading || !pcmanagerProxyReady || pcmanagerProxyLocked"
                  class="min-h-11 w-full border border-gray-200 rounded-lg bg-transparent px-3 text-sm outline-none disabled:cursor-not-allowed dark:border-gray-700 disabled:opacity-50"
                  @change="changePcManagerProxy"
                >
                  <option value="direct">直连</option>
                  <option value="static">静态代理</option>
                </select>
              </label>
              <label class="block">
                <span class="mb-1.5 block text-sm font-medium" :style="{ color: 'var(--theme-text)' }">代理配置</span>
                <select
                  v-model.number="pcmanagerProxyProfileId"
                  :disabled="pcmanagerProxyMode !== 'static' || pcmanagerProxyLoading || !pcmanagerProxyReady || pcmanagerProxyLocked"
                  class="min-h-11 w-full border border-gray-200 rounded-lg bg-transparent px-3 text-sm outline-none disabled:cursor-not-allowed dark:border-gray-700 disabled:opacity-50"
                  @change="changePcManagerProxy"
                >
                  <option :value="null">{{ pcmanagerProxyProfiles.length ? '请选择代理' : '请先到代理设置添加' }}</option>
                  <option v-for="profile in pcmanagerProxyProfiles" :key="profile.id" :value="profile.id">
                    {{ profile.name }}<template v-if="!profile.redacted && profile.host && profile.port">（{{ profile.host }}:{{ profile.port }}）</template>
                  </option>
                </select>
              </label>
            </div>

            <div v-if="pcmanagerProxyError" role="alert" class="rounded-lg bg-red-50 p-3 text-sm text-red-700 dark:bg-red-900/20 dark:text-red-300">
              <p>{{ pcmanagerProxyError }}</p>
              <BaseButton variant="outline" class="mt-2" :loading="pcmanagerProxyLoading" @click="retryPcManagerProxyOptions">
                重试加载
              </BaseButton>
            </div>
            <div class="rounded-lg px-3 py-2 text-xs leading-5" style="background-color: color-mix(in srgb, var(--theme-primary) 8%, transparent); color: var(--theme-text);">
              切换代理后请扫新码。
            </div>

            <div
              v-if="pcmanagerError"
              role="alert"
              class="rounded-lg bg-red-50 p-3 text-sm text-red-700 leading-6 dark:bg-red-900/20 dark:text-red-300"
            >
              {{ pcmanagerError }}
            </div>

            <div v-if="pcmanagerQrImage" class="mx-auto aspect-square max-w-60 w-full overflow-hidden border border-gray-200 rounded-lg bg-white p-2 dark:border-gray-700">
              <img
                :src="pcmanagerQrImage"
                alt="电脑管家微信登录二维码"
                class="h-full w-full object-contain"
                width="224"
                height="224"
              >
            </div>
            <div v-else class="mx-auto aspect-square max-w-60 w-full flex items-center justify-center border border-gray-200 rounded-lg bg-gray-50 dark:border-gray-700 dark:bg-gray-800">
              <span
                class="text-5xl"
                :class="pcmanagerBusy ? 'i-svg-spinners-ring-resize animate-spin' : 'i-carbon-qr-code'"
                :style="{ color: 'var(--theme-primary)' }"
              />
            </div>

            <div
              aria-live="polite"
              class="min-h-11 flex items-center justify-center gap-2 rounded-lg px-3 text-center text-sm font-medium"
              :style="{
                backgroundColor: pcmanagerStage === 'unknown'
                  ? 'color-mix(in srgb, #d97706 12%, transparent)'
                  : 'color-mix(in srgb, var(--theme-primary) 10%, transparent)',
                color: 'var(--theme-text)',
              }"
            >
              <span v-if="pcmanagerStage === 'scanned'" class="i-carbon-mobile-check" :style="{ color: 'var(--theme-primary)' }" />
              <span v-else-if="pcmanagerStage === 'unknown'" class="i-carbon-warning-alt" style="color: #b45309" />
              <span v-else-if="pcmanagerBusy" class="i-svg-spinners-ring-resize animate-spin" :style="{ color: 'var(--theme-primary)' }" />
              <span v-else class="i-carbon-scan" :style="{ color: 'var(--theme-primary)' }" />
              <span>{{ pcmanagerStatusText }}</span>
            </div>

            <div class="flex flex-wrap justify-end gap-2 pt-1">
              <BaseButton variant="outline" @click="close">
                取消
              </BaseButton>
              <BaseButton
                variant="primary"
                :loading="pcmanagerBusy || pcmanagerProxyLoading"
                :disabled="!pcmanagerProxyReady"
                @click="startPcManagerLogin"
              >
                <span v-if="pcmanagerStage !== 'idle'" class="i-carbon-renew mr-1" />
                {{ pcmanagerStage === 'idle' ? '准备二维码…' : '重新生成' }}
              </BaseButton>
            </div>
          </template>
        </div>

        <div v-if="activeTab === 'manual'" class="space-y-4">
          <BaseInput
            v-model="form.name"
            label="账号备注（可选）"
            placeholder="留空则使用默认账号名"
          />

          <BaseTextarea
            v-model="form.code"
            label="Code"
            placeholder="请输入登录 Code"
            :rows="3"
          />

          <div v-if="!editData" class="flex gap-4">
            <label class="flex cursor-pointer items-center gap-2">
              <input
                v-model="form.platform"
                type="radio"
                value="qq"
                class="h-4 w-4"
                :style="{ accentColor: 'var(--theme-primary)' }"
              >
              <span class="text-sm" :style="{ color: 'var(--theme-text)' }">QQ 小程序</span>
            </label>
            <label class="flex cursor-pointer items-center gap-2">
              <input
                v-model="form.platform"
                type="radio"
                value="wx"
                class="h-4 w-4"
                :style="{ accentColor: 'var(--theme-primary)' }"
              >
              <span class="text-sm" :style="{ color: 'var(--theme-text)' }">微信小程序</span>
            </label>
          </div>

          <div class="flex justify-end gap-2 pt-4">
            <BaseButton variant="outline" @click="close">
              取消
            </BaseButton>
            <BaseButton variant="primary" :loading="loading" @click="submitManual">
              {{ editData ? '保存' : '添加' }}
            </BaseButton>
          </div>
        </div>
      </div>
    </div>
  </ModalOverlay>
</template>
