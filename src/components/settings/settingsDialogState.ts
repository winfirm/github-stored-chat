import { create } from 'zustand'
import { useSettings } from '../../services/settings.js'

/** 设置弹窗的分组：通用设置 / 数据管理 / 本地模型 / GitHub 同步 */
export type SettingsSection = 'general' | 'data' | 'model' | 'github'

/** 设置弹窗：侧边栏底部、没有 API Key 时的操作与 401 提示都可以打开；section 为打开时选中的分组 */
export const useSettingsDialog = create(() => ({
  open: false,
  section: 'general' as SettingsSection,
}))

export const openSettings = (section: SettingsSection) =>
  useSettingsDialog.setState({ open: true, section })

export const closeSettings = () => useSettingsDialog.setState({ open: false })

/** 没有 API Key 时打开设置并选中 API Key 所在的「数据管理」，返回是否已有 Key */
export const ensureApiKey = () => {
  if (useSettings.getState().apiKey) {
    return true
  }
  openSettings('data')
  return false
}

/** 本地模型未配置时打开「本地模型」设置并返回是否可用 */
export const ensureLocalModel = () => {
  const settings = useSettings.getState()
  if (settings.localLlmBaseUrl.trim() && settings.localLlmModel.trim()) {
    return true
  }
  openSettings('model')
  return false
}
