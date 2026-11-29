/**
 * Agent 聊天封装:基于官方 @ag-ui/client 的 HttpAgent 直连后端 AG-UI 接口。
 *
 * 架构说明(为什么浏览器直连、不加 Node Runtime):
 * 后端 /agent 要求每个请求携带"当前用户自己的令牌"(Authorization: Bearer),
 * HttpAgent 的 headers 正好按请求携带 —— 每个用户的身份跟着自己的请求走。
 * 多加一层 Runtime 反而要额外解决"令牌如何从浏览器转发到 Runtime 再到后端",
 * 还多一个需要部署和复现验证的服务。任务书允许采用官方直接接入方式。
 *
 * 多轮上下文:后端 Agent 本身无状态,每轮由前端把历史消息完整带回
 * (AG-UI 协议的 messages 字段),"新建对话"即清空本地历史。
 *
 * 第四天新增:看门狗超时与错误文案脱敏(任务书 §七:失败要有上限、
 * 不泄露内部细节,并提供合理重试)。
 */

import { HttpAgent } from '@ag-ui/client'
import type { BaseEvent, RunAgentInput, Message } from '@ag-ui/client'
import { API_BASE_URL } from './api'

/** 首个事件的最长等待:60 秒没有任何事件视为挂起 */
const FIRST_EVENT_TIMEOUT_MS = 60_000
/** 单轮最长运行时间:2 分钟,防止无限流 */
const MAX_RUN_TIMEOUT_MS = 120_000

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
}

export interface RunChatOptions {
  /** 当前登录用户的令牌,放 Authorization 头;后端据此过滤数据 */
  token: string
  /** 之前的对话历史(不含本条新消息) */
  history: ChatMessage[]
  /** 本条用户输入 */
  text: string
  /** 会话 ID:同一段对话保持不变,"新建对话"时更换 */
  threadId: string
  /** 流式文本增量 */
  onDelta: (delta: string) => void
  /** 工具调用开始(用于"正在查询待办…"提示) */
  onToolCall?: (toolName: string) => void
}

function newId(): string {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function newThreadId(): string {
  return newId()
}

/** 把底层错误翻译成给用户看的文案:不透传堆栈和内部细节。 */
export function friendlyChatError(error: unknown): string {
  if (!(error instanceof Error)) return '对话失败，请稍后再试'
  if (isUnauthorizedError(error)) return error.message
  const raw = error.message
  if (raw.includes('超时')) return raw
  if (raw.length > 160 || /[<{]|Traceback|Exception/i.test(raw)) {
    return 'AI 服务暂时不可用，请点击「重新发送」再试一次'
  }
  return raw
}

/** 发起一轮对话:建立 SSE 事件流,边收边回调,流结束(或出错/超时)时 Promise 结束。 */
export async function runChatTurn(options: RunChatOptions): Promise<void> {
  const { token, history, text, threadId, onDelta, onToolCall } = options

  const historyWithUser: ChatMessage[] = [
    ...history,
    { id: newId(), role: 'user' as const, content: text },
  ]
  const messages: Message[] = historyWithUser.map((message) => ({
    id: message.id,
    role: message.role,
    content: message.content,
  }))

  const agent = new HttpAgent({
    url: `${API_BASE_URL}/agent`,
    headers: { Authorization: `Bearer ${token}` },
  })

  const input: RunAgentInput = {
    threadId,
    runId: newId(),
    messages,
    state: {},
    tools: [],
    context: [],
    forwardedProps: {},
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false
    let firstEventSeen = false
    let subscription: { unsubscribe(): void } | undefined

    const firstTimer = setTimeout(() => {
      if (!firstEventSeen) {
        fail(new Error('AI 响应超时，请点击「重新发送」再试一次'))
      }
    }, FIRST_EVENT_TIMEOUT_MS)
    const maxTimer = setTimeout(() => {
      fail(new Error('AI 响应超时，请点击「重新发送」再试一次'))
    }, MAX_RUN_TIMEOUT_MS)

    const cleanup = () => {
      clearTimeout(firstTimer)
      clearTimeout(maxTimer)
    }
    function fail(err: Error): void {
      if (settled) return
      settled = true
      cleanup()
      subscription?.unsubscribe()
      reject(err)
    }
    function finish(): void {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }

    subscription = agent.run(input).subscribe({
      next: (event: BaseEvent) => {
        firstEventSeen = true
        if (event.type === 'TEXT_MESSAGE_CONTENT' && 'delta' in event) {
          onDelta((event as unknown as { delta: string }).delta)
        } else if (event.type === 'TOOL_CALL_START' && 'toolCallName' in event) {
          onToolCall?.((event as unknown as { toolCallName: string }).toolCallName)
        } else if (event.type === 'RUN_ERROR') {
          const detail = (event as unknown as { message?: string }).message
          fail(new Error(detail ?? 'Agent 运行出错，请稍后再试'))
        }
      },
      error: (error: unknown) => {
        fail(error instanceof Error ? error : new Error(String(error)))
      },
      complete: () => {
        finish()
      },
    })
  })
}

/** 判断一个运行错误是不是"登录失效"(交给全局处理,跳回登录页)。 */
export function isUnauthorizedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return /401|登录状态|invalid_grant|Unauthorized/i.test(error.message)
}
