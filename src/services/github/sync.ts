import { create } from 'zustand'
import { isGithubConfigured, useSettings } from '../settings.js'
import { normalizeSession } from '../chat/branches.js'
import {
  toSessionSummary,
  type Session,
  type SessionSummary,
} from '../chat/types.js'
import {
  deleteFile,
  getFile,
  putFile,
  type GithubRepoConfig,
} from './client.js'

/**
 * 会话同步到 GitHub：
 * - 仓库结构：{目录}/chats/index.json（会话摘要列表）+ {目录}/chats/sessions/{id}.json（完整会话）
 * - 目录可在设置中配置多个，逗号分隔，默认根目录；每个目录都保存一份相同数据
 * - 本地 IndexedDB 仍是主存储；每次会话落盘后排队推送，切换/启动时从远端补齐列表与内容
 * - 所有写操作串行执行，避免 index.json 并发覆盖
 */

const INDEX_VERSION = 1
const PUSH_DELAY = 1200
/** 单次自动推送最多尝试次数（含首次）；失败后按指数退避重试。 */
const PUSH_MAX_ATTEMPTS = 3
const PUSH_RETRY_BASE_DELAY = 3000

/** 规范化目录：统一斜杠、去掉空白与空段，根目录用空串表示；去重并保持输入顺序。 */
export const normalizeGithubDirs = (value: string): string[] => {
  const dirs = value.split(/[,，]/).map((item) =>
    item
      .trim()
      .replace(/\\/g, '/')
      .split('/')
      .map((segment) => segment.trim())
      .filter((segment) => segment && segment !== '.' && segment !== '..')
      .join('/')
  )
  return [...new Set(dirs)]
}

const currentDirs = (): string[] => {
  const dirs = normalizeGithubDirs(useSettings.getState().githubDirs)
  return dirs.length > 0 ? dirs : ['']
}

/** 删除时同时尝试会话原目录与当前配置的所有目录，清理历史镜像遗留副本。 */
const dirsForDeletion = (preferred: string): string[] => [
  ...new Set([preferred, ...currentDirs()]),
]

/** 当前选中的会话目录；设置中的值失效时回退到第一个配置目录。 */
export const resolveActiveChatDir = (): string => {
  const { githubDirs, activeChatDir } = useSettings.getState()
  const dirs = normalizeGithubDirs(githubDirs)
  return dirs.includes(activeChatDir) ? activeChatDir : (dirs[0] ?? '')
}

const joinPath = (...parts: string[]): string => parts.filter(Boolean).join('/')

const indexPath = (root: string): string => joinPath(root, 'chats', 'index.json')
const sessionPath = (root: string, id: string): string =>
  joinPath(root, 'chats', 'sessions', `${id}.json`)

export type GithubSyncStatus = 'idle' | 'syncing' | 'error'

/** 单个会话的同步状态，用于在会话标题后展示 */
export type SessionSyncEntry = {
  status: 'syncing' | 'synced' | 'error'
  error?: string
  at: number
}

type GithubSyncState = {
  status: GithubSyncStatus
  error: string | null
  lastSyncedAt: number | null
  sessionStatus: Record<string, SessionSyncEntry>
}

export const useGithubSync = create<GithubSyncState>(() => ({
  status: 'idle',
  error: null,
  lastSyncedAt: null,
  sessionStatus: {},
}))

const markSyncing = () => useGithubSync.setState({ status: 'syncing', error: null })
const markIdle = () => useGithubSync.setState({ status: 'idle', error: null, lastSyncedAt: Date.now() })
const markError = (error: unknown) => {
  // 控制台保留完整错误，便于排查鉴权、分支或限流问题。
  // eslint-disable-next-line no-console
  console.error('[github-sync]', error)
  useGithubSync.setState({
    status: 'error',
    error: error instanceof Error ? error.message : String(error),
  })
}

const setSessionStatus = (
  id: string,
  status: SessionSyncEntry['status'],
  error?: string
): void =>
  useGithubSync.setState((state) => ({
    sessionStatus: { ...state.sessionStatus, [id]: { status, error, at: Date.now() } },
  }))

const clearSessionStatus = (id: string): void =>
  useGithubSync.setState((state) => {
    if (!Object.hasOwn(state.sessionStatus, id)) {
      return state
    }
    return {
      sessionStatus: Object.fromEntries(
        Object.entries(state.sessionStatus).filter(([key]) => key !== id)
      ),
    }
  })

const currentConfig = (): GithubRepoConfig | null => {
  const settings = useSettings.getState()
  if (!isGithubConfigured(settings) || !settings.githubToken) {
    return null
  }
  return {
    token: settings.githubToken.trim(),
    owner: settings.githubOwner.trim(),
    repo: settings.githubRepo.trim(),
    branch: settings.githubBranch.trim() || 'main',
  }
}

/** 当前设置是否已启用且填好了 GitHub 同步 */
export const isGithubSyncReady = (): boolean => currentConfig() !== null

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 删除墓碑：本地删除成功但远端删除可能因刷新、断网未完成。
 * 记录 id 后，拉取索引时忽略这些会话，并在下次启动时重试远端删除，
 * 避免刷新后会话又被远端索引带回列表。
 */
const TOMBSTONE_KEY = 'chat-demo:github-tombstones'

type Tombstone = { id: string; dir: string }

const readTombstones = (): Tombstone[] => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(TOMBSTONE_KEY) ?? '[]')
    return Array.isArray(parsed)
      ? parsed.filter(
          (item): item is Tombstone =>
            isRecord(item) && typeof item.id === 'string' && typeof item.dir === 'string'
        )
      : []
  } catch {
    return []
  }
}

const writeTombstones = (list: Tombstone[]): void => {
  try {
    localStorage.setItem(TOMBSTONE_KEY, JSON.stringify(list))
  } catch {
    // 存储不可用时仍继续尝试远端删除
  }
}

const addTombstone = (id: string, dir: string): void => {
  const list = readTombstones()
  if (!list.some((item) => item.id === id)) {
    writeTombstones([...list, { id, dir }])
  }
}

const removeTombstone = (id: string): void =>
  writeTombstones(readTombstones().filter((item) => item.id !== id))

const isTombstoned = (id: string): boolean =>
  readTombstones().some((item) => item.id === id)

const isSessionSummary = (value: unknown): value is SessionSummary =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  !/[/\\]/.test(value.id) &&
  typeof value.title === 'string' &&
  typeof value.createdAt === 'number' &&
  typeof value.updatedAt === 'number'

const parseIndex = (data: unknown): SessionSummary[] => {
  if (!isRecord(data) || !Array.isArray(data.sessions)) {
    return []
  }
  return data.sessions.filter(isSessionSummary)
}

/** 校验远端会话的最小结构，其余字段沿用本地格式并由 normalizeSession 兼容旧数据 */
const parseSession = (data: unknown): Session | null => {
  if (
    !isRecord(data) ||
    typeof data.id !== 'string' ||
    /[/\\]/.test(data.id) ||
    typeof data.title !== 'string' ||
    typeof data.createdAt !== 'number' ||
    typeof data.updatedAt !== 'number' ||
    !Array.isArray(data.messages)
  ) {
    return null
  }
  return normalizeSession({
    id: data.id,
    title: data.title,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    messages: data.messages as Session['messages'],
    ...(data.rootMessageId === null || typeof data.rootMessageId === 'string'
      ? { rootMessageId: data.rootMessageId }
      : {}),
  })
}

/** 写入串行队列 */
let chain: Promise<unknown> = Promise.resolve()

const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
  const task = chain.then(run)
  chain = task.catch(() => undefined)
  return task
}

const sorted = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

/**
 * 读取所有配置目录下的 index 并按会话 id 合并（保留 updatedAt 较新的条目）；
 * 任一目录不存在时跳过。文件都不存在时返回空数组。
 */
export const pullGithubSummaries = async (): Promise<SessionSummary[]> => {
  const config = currentConfig()
  if (!config) {
    return []
  }
  markSyncing()
  try {
    const hidden = new Set(readTombstones().map((item) => item.id))
    const byId = new Map<string, SessionSummary>()
    for (const dir of currentDirs()) {
      const file = await getFile(config, indexPath(dir))
      if (!file) {
        continue
      }
      for (const item of parseIndex(file.data)) {
        // 已删除但远端尚未清理的会话不再回到列表。
        if (hidden.has(item.id)) {
          continue
        }
        // 索引条目属于当前读取的目录，带上目录便于列表按 tab 分组。
        const tagged = { ...item, dir }
        const previous = byId.get(tagged.id)
        if (!previous || tagged.updatedAt > previous.updatedAt) {
          byId.set(tagged.id, tagged)
        }
      }
    }
    markIdle()
    // 顺手重试上次未完成的远端删除。
    retryTombstonedDeletions()
    return [...byId.values()]
  } catch (error) {
    markError(error)
    throw error
  }
}

/**
 * 按需从远端读取单个会话：优先尝试会话所属目录，再依次尝试其余目录，
 * 返回第一个有效副本并标记其来源目录。
 */
export const fetchGithubSession = async (
  id: string,
  preferredDir?: string
): Promise<Session | null> => {
  const config = currentConfig()
  if (!config || isTombstoned(id)) {
    return null
  }
  const configured = currentDirs()
  const dirs =
    preferredDir === undefined
      ? configured
      : [preferredDir, ...configured.filter((dir) => dir !== preferredDir)]
  for (const dir of dirs) {
    const file = await getFile(config, sessionPath(dir, id))
    if (!file) {
      continue
    }
    const session = parseSession(file.data)
    if (session) {
      setSessionStatus(id, 'synced')
      return { ...session, dir }
    }
  }
  return null
}

const updateIndexInDir = async (
  config: GithubRepoConfig,
  root: string,
  mutate: (sessions: SessionSummary[]) => SessionSummary[]
): Promise<void> => {
  const file = await getFile(config, indexPath(root))
  const sessions = mutate(file ? parseIndex(file.data) : [])
  const next = { version: INDEX_VERSION, sessions: sorted(sessions) }
  // 目录里原本没有索引且删除后为空时，不创建多余的 index.json。
  if (!file && next.sessions.length === 0) {
    return
  }
  // 内容未变化时跳过写入，避免每次落盘都产生空提交。
  if (file && JSON.stringify(next, null, 2) === file.text) {
    return
  }
  await putFile(config, indexPath(root), next, 'Update chat index', file?.sha ?? null)
}

const upsertSummary = (config: GithubRepoConfig, root: string, summary: SessionSummary) =>
  updateIndexInDir(config, root, (sessions) => [
    ...sessions.filter((item) => item.id !== summary.id),
    summary,
  ])

const removeSummary = (config: GithubRepoConfig, root: string, id: string) =>
  updateIndexInDir(config, root, (sessions) => sessions.filter((item) => item.id !== id))

/** 仍处于生成中的会话不推送，等收尾后的落盘再推。 */
const isSettled = (session: Session): boolean =>
  !session.messages.some(
    (message) =>
      message.role === 'assistant' &&
      (message.status === 'pending' || message.status === 'streaming')
  )

const pushSession = async (config: GithubRepoConfig, session: Session): Promise<void> => {
  // 已删除的会话不允许被延迟推送重新写回仓库。
  if (isTombstoned(session.id)) {
    return
  }
  const dir = session.dir ?? ''
  await putFile(
    config,
    sessionPath(dir, session.id),
    session,
    `Update chat ${session.id}`,
    undefined
  )
  await upsertSummary(config, dir, toSessionSummary(session))
}

type PendingPush = {
  session: Session
  timer: ReturnType<typeof setTimeout>
  attempts: number
}

const pending = new Map<string, PendingPush>()
/** 重试次数用尽后仍失败的会话；页面恢复可见或网络恢复时再试一次。 */
const failedPushes = new Map<string, Session>()

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const scheduleRetry = (id: string, entry: PendingPush): void => {
  const delay = PUSH_RETRY_BASE_DELAY * 2 ** entry.attempts
  const timer = setTimeout(() => flush(id), delay)
  pending.set(id, { ...entry, timer })
}

const flush = (id: string): void => {
  const entry = pending.get(id)
  if (!entry) {
    return
  }
  clearTimeout(entry.timer)
  pending.delete(id)
  // 已删除的会话不再推送。
  if (isTombstoned(id)) {
    clearSessionStatus(id)
    return
  }
  const config = currentConfig()
  if (!config) {
    return
  }
  markSyncing()
  setSessionStatus(id, 'syncing')
  void enqueue(() => pushSession(config, entry.session))
    .then(() => {
      failedPushes.delete(id)
      markIdle()
      setSessionStatus(id, 'synced')
    })
    .catch((error: unknown) => {
      // 页面切后台、网络抖动、GitHub 短暂限流等瞬时失败自动退避重试。
      if (entry.attempts + 1 < PUSH_MAX_ATTEMPTS && !isTombstoned(id)) {
        scheduleRetry(id, { ...entry, attempts: entry.attempts + 1 })
        return
      }
      failedPushes.set(id, entry.session)
      markError(error)
      setSessionStatus(id, 'error', errorMessage(error))
    })
}

/** 重新推送失败/待推送的会话：页面恢复可见、网络恢复或手动触发时调用。 */
export const retryGithubPushes = (): void => {
  for (const [id, session] of [...failedPushes]) {
    if (isTombstoned(id) || pending.has(id)) {
      continue
    }
    const timer = setTimeout(() => flush(id), 0)
    pending.set(id, { session, timer, attempts: 0 })
  }
  failedPushes.clear()
  flushGithubPushes()
}

/** 取消尚未发送的防抖推送（删除会话时调用，避免已删会话被重新写回）。 */
export const cancelGithubPush = (id: string): void => {
  const entry = pending.get(id)
  if (entry) {
    clearTimeout(entry.timer)
    pending.delete(id)
  }
  failedPushes.delete(id)
}

/** 会话落盘后调用；流式中的中间状态不会触发推送。 */
export const scheduleGithubPush = (session: Session): void => {
  if (!currentConfig() || !isSettled(session) || isTombstoned(session.id)) {
    return
  }
  failedPushes.delete(session.id)
  const existing = pending.get(session.id)
  if (existing) {
    clearTimeout(existing.timer)
  }
  const timer = setTimeout(() => flush(session.id), PUSH_DELAY)
  pending.set(session.id, { session, timer, attempts: 0 })
}

/** 页面隐藏或关闭前立即推送，不等待防抖。 */
export const flushGithubPushes = (): void => {
  for (const id of [...pending.keys()]) {
    flush(id)
  }
}

/**
 * 删除远端会话与索引项；失败只记录状态，不影响本地删除。
 * 先记录墓碑并取消待推送任务，即使刷新时远端删除尚未完成，也不会被拉回列表。
 */
export const deleteGithubSession = (id: string, dir = ''): void => {
  cancelGithubPush(id)
  clearSessionStatus(id)
  const config = currentConfig()
  if (!config) {
    return
  }
  addTombstone(id, dir)
  markSyncing()
  void enqueue(async () => {
    for (const target of dirsForDeletion(dir)) {
      await deleteFile(config, sessionPath(target, id), `Delete chat ${id}`)
      await removeSummary(config, target, id)
    }
    removeTombstone(id)
  })
    .then(markIdle)
    .catch(markError)
}

/** 重试上次未完成的远端删除；每个墓碑重试一次，失败则保留到下次启动。 */
const retryTombstonedDeletions = (): void => {
  const config = currentConfig()
  const list = readTombstones()
  if (!config || list.length === 0) {
    return
  }
  void enqueue(async () => {
    for (const item of list) {
      try {
        for (const target of dirsForDeletion(item.dir)) {
          await deleteFile(config, sessionPath(target, item.id), `Delete chat ${item.id}`)
          await removeSummary(config, target, item.id)
        }
        removeTombstone(item.id)
      } catch {
        // 保留墓碑，下次启动或同步时继续重试
      }
    }
  }).catch(() => undefined)
}

/** 手动全量同步：把所有本地会话推送到远端并重建索引。 */
export const pushAllSessionsToGithub = async (sessions: Session[]): Promise<void> => {
  const config = currentConfig()
  if (!config) {
    throw new Error('GitHub sync is not configured')
  }
  markSyncing()
  // 墓碑中的会话已被删除，手动同步时跳过。
  const active = sessions.filter((session) => !isTombstoned(session.id))
  const dirs = [...new Set(active.map((session) => session.dir ?? ''))]
  for (const session of active) {
    setSessionStatus(session.id, 'syncing')
  }
  try {
    await enqueue(async () => {
      for (const dir of dirs) {
        const list = active.filter((session) => (session.dir ?? '') === dir)
        for (const session of list) {
          await putFile(
            config,
            sessionPath(dir, session.id),
            session,
            `Update chat ${session.id}`,
            undefined
          )
        }
        // 与远端索引合并，保留尚未加载到本地的远端会话条目。
        await updateIndexInDir(config, dir, (existing) => {
          const byId = new Map(existing.map((item) => [item.id, item]))
          for (const session of list) {
            byId.set(session.id, toSessionSummary(session))
          }
          return [...byId.values()]
        })
      }
    })
    for (const session of active) {
      setSessionStatus(session.id, 'synced')
    }
    markIdle()
  } catch (error) {
    for (const session of active) {
      setSessionStatus(
        session.id,
        'error',
        error instanceof Error ? error.message : String(error)
      )
    }
    markError(error)
    throw error
  }
}
