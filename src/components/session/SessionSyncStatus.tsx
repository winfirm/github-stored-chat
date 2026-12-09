import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import { useGithubSync } from '../../services/github/sync.js'
import { isGithubConfigured, useSettings } from '../../services/settings.js'
import {
  IconCheckOutline16,
  IconLoadingOutline16,
  IconWarningOutline16,
} from '../base/icons.js'
import styles from './SessionSyncStatus.module.css'

/**
 * 当前会话在 GitHub 上的同步状态，显示在会话标题之后。
 * 仅配置了 GitHub 同步且该会话有同步记录时出现。
 */
export const SessionSyncStatus = ({ sessionId }: { sessionId: string }) => {
  const t = useTranslate()
  const configured = useSettings((state) => isGithubConfigured(state))
  const entry = useGithubSync((state) => state.sessionStatus[sessionId])
  if (!configured || !entry) {
    return null
  }
  const label =
    entry.status === 'syncing'
      ? t('sessionSyncSyncing')
      : entry.status === 'error'
        ? t('sessionSyncFailed')
        : t('sessionSyncSynced')
  return (
    <span
      className={clsx(styles.status, styles[entry.status])}
      title={entry.error || label}
      role="status"
      aria-live="polite"
    >
      {entry.status === 'syncing' ? (
        <IconLoadingOutline16 />
      ) : entry.status === 'error' ? (
        <IconWarningOutline16 />
      ) : (
        <IconCheckOutline16 />
      )}
      <span className={styles.label}>{label}</span>
    </span>
  )
}
