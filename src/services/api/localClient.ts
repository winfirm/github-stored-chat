import { createId } from '../../utils/id.js'
import { ApiError } from './client.js'
import { readServerSentEvents } from './sse.js'
import type { MessageParam, MessageStreamEvent, StopReason } from './types.js'

/**
 * 本地大模型（LMStudio / Ollama / vLLM 等）通过 OpenAI 兼容的
 * POST {baseURL}/chat/completions 流式返回。这里把增量转换成应用内部的
 * Anthropic 风格 MessageStreamEvent，从而复用现有的累积、渲染与持久化逻辑。
 */

/** OpenAI 兼容的消息结构 */
export type LocalChatMessage = {
  role: 'system' | 'user' | 'assistant'
  content: string
}

type OpenAIChunk = {
  choices?: {
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      reasoning?: string | null
    }
    finish_reason?: string | null
  }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
  error?: { message?: string }
}

/** 内容块转纯文本：本地模型不接收图片/文档 file_id 与服务端工具块。 */
const joinText = (
  content: string | readonly { type: string; text?: string }[]
): string =>
  typeof content === 'string'
    ? content
    : content
        .flatMap((block) => (block.type === 'text' && block.text ? [block.text] : []))
        .join('')

/**
 * 把内部请求消息转换为 OpenAI 消息：跳过 latest_reminder 与服务端工具块；
 * 本地模型不接收 Files API 的 file_id，附件内容不会进入请求。
 */
export const toLocalChatMessages = (messages: MessageParam[]): LocalChatMessage[] =>
  messages.flatMap((message): LocalChatMessage[] => {
    if (message.role === 'latest_reminder') {
      return []
    }
    if (message.role === 'user') {
      return [{ role: 'user', content: joinText(message.content) }]
    }
    const content = joinText(message.content)
    return content ? [{ role: 'assistant', content }] : []
  })

/**
 * 去掉末尾斜杠；允许用户填写完整的 /chat/completions 地址。
 * 只填 host（如 http://localhost:1234）时补上 LMStudio 常用的 /v1。
 */
const completionsUrl = (baseUrl: string): string => {
  let base = baseUrl.trim().replace(/\/+$/, '')
  if (base.endsWith('/chat/completions')) {
    return base
  }
  try {
    const url = new URL(base)
    if (url.pathname === '' || url.pathname === '/') {
      base = `${url.origin}/v1`
    }
  } catch {
    // 非法地址原样拼接，由 fetch 报错
  }
  return `${base}/chat/completions`
}

const toUsage = (
  usage: OpenAIChunk['usage']
): { input_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number; output_tokens: number } | undefined =>
  usage
    ? {
        input_tokens: usage.prompt_tokens ?? 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: usage.completion_tokens ?? 0,
      }
    : undefined

const mapStopReason = (reason: string | null | undefined): StopReason => {
  switch (reason) {
    case 'length':
      return 'max_tokens'
    case 'tool_calls':
      return 'tool_use'
    case 'content_filter':
      return 'refusal'
    default:
      return 'end_turn'
  }
}

const readOpenAIError = async (response: Response): Promise<ApiError> => {
  const text = await response.text().catch(() => '')
  try {
    const body: unknown = JSON.parse(text)
    const message =
      typeof body === 'object' && body !== null
        ? (body as { error?: { message?: unknown } }).error?.message
        : undefined
    return new ApiError('http', typeof message === 'string' ? message : text, response.status)
  } catch {
    return new ApiError('http', text || response.statusText, response.status)
  }
}

/**
 * 请求本地模型并逐个产出内部流式事件。
 * 深度思考会以 thinking 块呈现（LMStudio 的 reasoning_content / reasoning 字段）；
 * 正文以 text 块呈现。结束后统一补 message_delta 与 message_stop。
 */
export async function* streamLocalMessage(
  baseUrl: string,
  token: string,
  model: string,
  system: string,
  messages: LocalChatMessage[],
  thinking: boolean,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  }
  // Token 可选：LMStudio 默认不鉴权，部分本地服务或代理需要 Bearer 认证。
  const trimmedToken = token.trim()
  if (trimmedToken) {
    headers.Authorization = `Bearer ${trimmedToken}`
  }
  let response: Response
  try {
    response = await fetch(completionsUrl(baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'system', content: system }, ...messages],
      }),
      signal,
    })
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    throw new ApiError('network', error instanceof Error ? error.message : String(error))
  }
  if (!response.ok) {
    throw await readOpenAIError(response)
  }
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw new ApiError('protocol', 'The local model did not return a streaming response')
  }

  const id = createId()
  yield { type: 'message_start', message: { id, model } }

  let blockIndex = -1
  let current: 'thinking' | 'text' | null = null
  let stopReason: StopReason = 'end_turn'
  let usage: ReturnType<typeof toUsage>

  const openBlock = function* (type: 'thinking' | 'text'): Generator<MessageStreamEvent> {
    blockIndex += 1
    current = type
    yield {
      type: 'content_block_start',
      index: blockIndex,
      content_block:
        type === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : { type: 'text', text: '' },
    }
  }
  const closeBlock = function* (): Generator<MessageStreamEvent> {
    if (current === null) {
      return
    }
    yield { type: 'content_block_stop', index: blockIndex }
    current = null
  }

  for await (const { data } of readServerSentEvents(response.body, signal)) {
    const payload = data.trim()
    if (!payload) {
      continue
    }
    if (payload === '[DONE]') {
      break
    }
    let chunk: OpenAIChunk
    try {
      chunk = JSON.parse(payload) as OpenAIChunk
    } catch {
      continue
    }
    if (chunk.error?.message) {
      throw new ApiError('stream', chunk.error.message)
    }
    usage = toUsage(chunk.usage) ?? usage
    const choice = chunk.choices?.[0]
    if (!choice) {
      continue
    }
    const delta = choice.delta
    const reasoning = delta?.reasoning_content ?? delta?.reasoning
    // 关闭深度思考时忽略模型仍可能返回的推理增量，只展示正文。
    if (thinking && typeof reasoning === 'string' && reasoning) {
      if (current !== 'thinking') {
        yield* closeBlock()
        yield* openBlock('thinking')
      }
      yield {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'thinking_delta', thinking: reasoning },
      }
    }
    if (typeof delta?.content === 'string' && delta.content) {
      if (current !== 'text') {
        yield* closeBlock()
        yield* openBlock('text')
      }
      yield {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'text_delta', text: delta.content },
      }
    }
    if (choice.finish_reason) {
      stopReason = mapStopReason(choice.finish_reason)
    }
  }

  yield* closeBlock()
  yield {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage,
  }
  yield { type: 'message_stop' }
}
