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
 */

import { HttpAgent } from '@ag-ui/client'
import type { BaseEvent, RunAgentInput, Message } from '@ag-ui/client'
import { API_BASE_URL } from './api'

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

/** 发起一轮对话:建立 SSE 事件流,边收边回调,流结束(或出错)时 Promise 结束。 */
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
    let rejected = false
    agent.run(input).subscribe({
      next: (event: BaseEvent) => {
        if (event.type === 'TEXT_MESSAGE_CONTENT' && 'delta' in event) {
          onDelta((event as unknown as { delta: string }).delta)
        } else if (event.type === 'TOOL_CALL_START' && 'toolCallName' in event) {
          onToolCall?.((event as unknown as { toolCallName: string }).toolCallName)
        } else if (event.type === 'RUN_ERROR') {
          rejected = true
          const detail = (event as unknown as { message?: string }).message
          reject(new Error(detail ?? 'Agent 运行出错，请稍后再试'))
        }
      },
      error: (error: unknown) => {
        rejected = true
        reject(error instanceof Error ? error : new Error(String(error)))
      },
      complete: () => {
        if (!rejected) resolve()
      },
    })
  })
}

/** 判断一个运行错误是不是"登录失效"(交给全局处理,跳回登录页)。 */
export function isUnauthorizedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return /401|登录状态|invalid_grant|Unauthorized/i.test(error.message)
}
