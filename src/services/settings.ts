import { create } from 'zustand'
import type { ChatModel } from './api/types.js'
import type { TtsVoice } from './api/speech.js'
import { normalizeLocation, type UserLocation } from './location.js'

export type Locale = 'zh-CN' | 'en-US'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

/** 当前使用的模型来源：DeepSeek 云端或本地 OpenAI 兼容服务 */
export type ModelProvider = 'deepseek' | 'local'

/** 本机设置，存 localStorage：API Key、语言、主题、位置、朗读音色、深度思考与智能搜索开关、侧边栏收起状态 */
type Settings = {
  apiKey: string | null
  locale: Locale
  themePreference: ThemePreference
  location: UserLocation | null
  ttsVoice: TtsVoice
  thinking: boolean
  search: boolean
  siderCollapsed: boolean
  /** 当前选中的模型来源与云端模型 */
  modelProvider: ModelProvider
  cloudModel: ChatModel
  /** 本地模型服务（如 LMStudio）的 OpenAI 兼容地址、模型名与可选 Token */
  localLlmBaseUrl: string
  localLlmModel: string
  localLlmToken: string
  /** GitHub 同步配置 */
  githubToken: string | null
  githubOwner: string
  githubRepo: string
  githubBranch: string
  /** 保存目录，逗号分隔；每个目录是一份独立的会话空间。默认仓库根目录。 */
  githubDirs: string
  /** 当前选中的会话目录；空串表示根目录。 */
  activeChatDir: string
  githubSyncEnabled: boolean
}

const DEFAULT_LOCAL_LLM_BASE_URL = 'http://localhost:1234/v1'
const DEFAULT_LOCAL_LLM_MODEL = 'google/gemma-4-e4b'
const DEFAULT_CLOUD_MODEL: ChatModel = 'deepseek-flash'

const KEYS = {
  apiKey: 'chat-demo:api-key',
  locale: 'chat-demo:locale',
  location: 'chat-demo:location',
  themePreference: 'chat-demo:theme-preference',
  ttsVoice: 'chat-demo:tts-voice',
  thinking: 'chat-demo:thinking',
  search: 'chat-demo:search',
  siderCollapsed: 'chat-demo:sider-collapsed',
  modelProvider: 'chat-demo:model-provider',
  cloudModel: 'chat-demo:cloud-model',
  localLlmBaseUrl: 'chat-demo:local-llm-base-url',
  localLlmModel: 'chat-demo:local-llm-model',
  localLlmToken: 'chat-demo:local-llm-token',
  githubToken: 'chat-demo:github-token',
  githubOwner: 'chat-demo:github-owner',
  githubRepo: 'chat-demo:github-repo',
  githubBranch: 'chat-demo:github-branch',
  githubDirs: 'chat-demo:github-dirs',
  activeChatDir: 'chat-demo:active-chat-dir',
  githubSyncEnabled: 'chat-demo:github-sync-enabled',
} as const

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = (): boolean =>
  (typeof navigator === 'undefined' ? 'zh' : navigator.language).toLowerCase().startsWith('zh')

const initialLocale = (): Locale => {
  const saved = read(KEYS.locale)
  if (saved === 'zh-CN' || saved === 'en-US') {
    return saved
  }
  return isChineseBrowser() ? 'zh-CN' : 'en-US'
}

const initialLocation = (): UserLocation | null => {
  try {
    const location = normalizeLocation(JSON.parse(read(KEYS.location) ?? 'null'))
    if (!location) {
      return null
    }
    return isChineseBrowser()
      ? location.region === 'CN' && location.province
        ? location
        : null
      : { region: location.region }
  } catch {
    return null
  }
}

/** 未保存过时跟随系统 */
const initialThemePreference = (): ThemePreference => {
  const saved = read(KEYS.themePreference)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

/** 未保存过时使用服务端默认音色 stella（海星） */
const initialTtsVoice = (): TtsVoice => (read(KEYS.ttsVoice) === 'tide' ? 'tide' : 'stella')

const initialModelProvider = (): ModelProvider =>
  read(KEYS.modelProvider) === 'local' ? 'local' : 'deepseek'

const initialCloudModel = (): ChatModel =>
  read(KEYS.cloudModel) === 'deepseek-v4-pro' ? 'deepseek-v4-pro' : DEFAULT_CLOUD_MODEL

export const useSettings = create<Settings>(() => ({
  apiKey: read(KEYS.apiKey),
  locale: initialLocale(),
  location: initialLocation(),
  themePreference: initialThemePreference(),
  ttsVoice: initialTtsVoice(),
  thinking: read(KEYS.thinking) === 'true',
  search: read(KEYS.search) === 'true',
  siderCollapsed: read(KEYS.siderCollapsed) === 'true',
  modelProvider: initialModelProvider(),
  cloudModel: initialCloudModel(),
  localLlmBaseUrl: read(KEYS.localLlmBaseUrl) ?? DEFAULT_LOCAL_LLM_BASE_URL,
  localLlmModel: read(KEYS.localLlmModel) ?? DEFAULT_LOCAL_LLM_MODEL,
  localLlmToken: read(KEYS.localLlmToken) ?? '',
  githubToken: read(KEYS.githubToken),
  githubOwner: read(KEYS.githubOwner) ?? '',
  githubRepo: read(KEYS.githubRepo) ?? '',
  githubBranch: read(KEYS.githubBranch) || 'main',
  githubDirs: read(KEYS.githubDirs) ?? '/',
  activeChatDir: read(KEYS.activeChatDir) ?? '',
  githubSyncEnabled: read(KEYS.githubSyncEnabled) !== 'false',
}))

/** 是否已具备可用的 GitHub 同步配置 */
export const isGithubConfigured = (settings = useSettings.getState()): boolean =>
  settings.githubSyncEnabled &&
  !!settings.githubToken?.trim() &&
  !!settings.githubOwner.trim() &&
  !!settings.githubRepo.trim()

/** 本地模型是否已填写地址和模型名 */
export const isLocalModelConfigured = (settings = useSettings.getState()): boolean =>
  !!settings.localLlmBaseUrl.trim() && !!settings.localLlmModel.trim()

export const setLocale = (locale: Locale) => {
  write(KEYS.locale, locale)
  useSettings.setState({ locale })
}

export const setLocation = (value: UserLocation | null) => {
  const location = normalizeLocation(value)
  write(KEYS.location, location ? JSON.stringify(location) : null)
  useSettings.setState({ location })
}

export const setThemePreference = (themePreference: ThemePreference) => {
  write(KEYS.themePreference, themePreference)
  useSettings.setState({ themePreference })
}

export const setTtsVoice = (ttsVoice: TtsVoice) => {
  write(KEYS.ttsVoice, ttsVoice)
  useSettings.setState({ ttsVoice })
}

export const setApiKey = (apiKey: string | null) => {
  write(KEYS.apiKey, apiKey)
  useSettings.setState({ apiKey })
}

export const setThinking = (thinking: boolean) => {
  write(KEYS.thinking, String(thinking))
  useSettings.setState({ thinking })
}

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {
  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}

export const setModelProvider = (modelProvider: ModelProvider) => {
  write(KEYS.modelProvider, modelProvider)
  useSettings.setState({ modelProvider })
}

export const setCloudModel = (cloudModel: ChatModel) => {
  write(KEYS.cloudModel, cloudModel)
  useSettings.setState({ cloudModel })
}

export const setLocalLlmBaseUrl = (localLlmBaseUrl: string) => {
  write(KEYS.localLlmBaseUrl, localLlmBaseUrl)
  useSettings.setState({ localLlmBaseUrl })
}

export const setLocalLlmModel = (localLlmModel: string) => {
  write(KEYS.localLlmModel, localLlmModel)
  useSettings.setState({ localLlmModel })
}

export const setLocalLlmToken = (localLlmToken: string) => {
  write(KEYS.localLlmToken, localLlmToken)
  useSettings.setState({ localLlmToken })
}

export type GithubConfig = {
  token: string
  owner: string
  repo: string
  branch: string
}

export const setGithubToken = (githubToken: string | null) => {
  write(KEYS.githubToken, githubToken)
  useSettings.setState({ githubToken })
}

export const setGithubOwner = (githubOwner: string) => {
  write(KEYS.githubOwner, githubOwner)
  useSettings.setState({ githubOwner })
}

export const setGithubRepo = (githubRepo: string) => {
  write(KEYS.githubRepo, githubRepo)
  useSettings.setState({ githubRepo })
}

export const setGithubBranch = (githubBranch: string) => {
  write(KEYS.githubBranch, githubBranch)
  useSettings.setState({ githubBranch })
}

export const setGithubDirs = (githubDirs: string) => {
  write(KEYS.githubDirs, githubDirs)
  useSettings.setState({ githubDirs })
}

export const setActiveChatDir = (activeChatDir: string) => {
  write(KEYS.activeChatDir, activeChatDir)
  useSettings.setState({ activeChatDir })
}

export const setGithubSyncEnabled = (githubSyncEnabled: boolean) => {
  write(KEYS.githubSyncEnabled, String(githubSyncEnabled))
  useSettings.setState({ githubSyncEnabled })
}
