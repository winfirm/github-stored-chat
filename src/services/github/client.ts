/**
 * 最小化的 GitHub Contents REST API 封装，用于把会话 JSON 保存到用户仓库。
 * 只依赖浏览器 fetch 与 localStorage 中的配置，不引入后端。
 */

export type GithubRepoConfig = {
  token: string
  owner: string
  repo: string
  branch: string
}

export class GithubError extends Error {
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'GithubError'
    this.status = status
  }
}

const API = 'https://api.github.com'
const GITHUB_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'Content-Type': 'application/json',
}
/** 写入时遇到 sha 冲突的重试次数；冲突通常来自缓存里的旧 sha 或多端同时写入。 */
const CONFLICT_RETRIES = 3
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Base64（UTF-8）编码，避免 btoa 对非 Latin-1 字符抛错。 */
const encodeBase64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  const chunkSize = 0x8000
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize))
  }
  return btoa(binary)
}

const decodeBase64 = (value: string): string => {
  const binary = atob(value.replace(/\s/g, ''))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return new TextDecoder().decode(bytes)
}

const encodePath = (path: string): string =>
  path.split('/').map((segment) => encodeURIComponent(segment)).join('/')

const contentsUrl = (config: GithubRepoConfig, path: string): string =>
  `${API}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${encodePath(path)}`

const requestHeaders = (config: GithubRepoConfig): HeadersInit => ({
  ...GITHUB_HEADERS,
  Authorization: `Bearer ${config.token}`,
})

const readGithubError = async (response: Response): Promise<GithubError> => {
  const text = await response.text().catch(() => '')
  let message = text || response.statusText
  try {
    const body: unknown = JSON.parse(text)
    const detail =
      typeof body === 'object' && body !== null
        ? (body as { message?: unknown }).message
        : undefined
    if (typeof detail === 'string') {
      message = detail
    }
  } catch {
    // 非 JSON 响应直接展示原文
  }
  // 带上 HTTP 状态码，便于区分鉴权（401/403）、分支或仓库不存在（404）等问题。
  return new GithubError(`${response.status} ${message}`, response.status)
}

export type RemoteFile = {
  /** 解析后的 JSON；文件内容不是 JSON 时为 undefined */
  data: unknown
  /** 原始文本，用于跳过无变化的写入 */
  text: string
  sha: string
}

/** 读取文件；不存在返回 null。 */
export const getFile = async (
  config: GithubRepoConfig,
  path: string,
  signal?: AbortSignal
): Promise<RemoteFile | null> => {
  const response = await fetch(
    // 时间戳参数确保每次读取都绕过 CDN/浏览器缓存，拿到最新 sha。
    `${contentsUrl(config, path)}?ref=${encodeURIComponent(config.branch || 'main')}&t=${Date.now()}`,
    { headers: requestHeaders(config), signal, cache: 'no-store' }
  )
  if (response.status === 404) {
    return null
  }
  if (!response.ok) {
    throw await readGithubError(response)
  }
  const body = (await response.json()) as {
    content?: string
    encoding?: string
    sha?: string
  }
  if (!body.sha) {
    throw new GithubError('GitHub returned an unexpected response', 502)
  }
  const text =
    body.encoding === 'base64' && body.content ? decodeBase64(body.content) : (body.content ?? '')
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    data = undefined
  }
  return { data, text, sha: body.sha }
}

/**
 * 写入 JSON 文件；内容与远端一致时跳过，避免产生空提交。
 * knownSha 为 undefined 时先读取远端确认是否存在；传 null 表示确定不存在。
 * 遇到 409（sha 冲突）时刷新一次 sha 后重试。
 */
export const putFile = async (
  config: GithubRepoConfig,
  path: string,
  value: unknown,
  message: string,
  knownSha?: string | null,
  signal?: AbortSignal
): Promise<void> => {
  const text = JSON.stringify(value, null, 2)
  let sha = knownSha
  if (sha === undefined) {
    const existing = await getFile(config, path, signal)
    if (existing?.text === text) {
      return
    }
    sha = existing?.sha ?? null
  }
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(contentsUrl(config, path), {
      method: 'PUT',
      headers: requestHeaders(config),
      body: JSON.stringify({
        message,
        content: encodeBase64(text),
        branch: config.branch || 'main',
        ...(sha ? { sha } : {}),
      }),
      signal,
      cache: 'no-store',
    })
    if (response.ok) {
      return
    }
    if (response.status === 409 && attempt < CONFLICT_RETRIES) {
      // 稍等后重新读取最新 sha 再写，给 GitHub 的读接口一点同步时间。
      await sleep(300 * 2 ** attempt)
      const existing = await getFile(config, path, signal)
      if (existing?.text === text) {
        return
      }
      sha = existing?.sha ?? null
      continue
    }
    throw await readGithubError(response)
  }
}

/** 删除文件；不存在时静默返回。 */
export const deleteFile = async (
  config: GithubRepoConfig,
  path: string,
  message: string,
  signal?: AbortSignal
): Promise<void> => {
  const existing = await getFile(config, path, signal)
  if (!existing) {
    return
  }
  const response = await fetch(contentsUrl(config, path), {
    method: 'DELETE',
    headers: requestHeaders(config),
    body: JSON.stringify({ message, sha: existing.sha, branch: config.branch || 'main' }),
    signal,
  })
  if (!response.ok && response.status !== 404) {
    throw await readGithubError(response)
  }
}
