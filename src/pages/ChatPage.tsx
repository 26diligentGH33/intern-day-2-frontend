/**
 * 任务助手对话页。
 *
 * 与 TodoPage 的分工:那边管"数据的增删改查",这边只管"问"——
 * Agent 是只读的,改数据的动作仍然回待办页手动操作。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { useAuth } from '../auth'
import { friendlyChatError, isUnauthorizedError, newThreadId, runChatTurn } from '../chat'
import type { ChatMessage } from '../chat'

interface UiMessage extends ChatMessage {
  /** 该条消息是否仍在流式接收中 */
  streaming: boolean
}

export function ChatPage() {
  const { user, token } = useAuth()

  const [messages, setMessages] = useState<UiMessage[]>([])
  const [draft, setDraft] = useState('')
  const [threadId, setThreadId] = useState(newThreadId)
  const [running, setRunning] = useState(false)
  const [toolHint, setToolHint] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** 最后一次成功发出的用户输入,供「重新发送」复用 */
  const lastSentRef = useRef<string | null>(null)

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // 新回复到达时滚到底部
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight })
  }, [messages, toolHint])

  const send = useCallback(
    async (text: string) => {
      if (!text || running || !token) return

      const history = messages.map(({ id, role, content }) => ({ id, role, content }))
      setRunning(true)
      setError(null)
      setToolHint(null)
      setMessages((prev) => [
        ...prev,
        { id: `u-${crypto.randomUUID()}`, role: 'user', content: text, streaming: false },
        { id: `a-${crypto.randomUUID()}`, role: 'assistant', content: '', streaming: true },
      ])

      try {
        await runChatTurn({
          token,
          history,
          text,
          threadId,
          onDelta: (delta) => {
            if (!mountedRef.current) return
            setMessages((prev) => {
              const next = [...prev]
              const last = next[next.length - 1]
              if (last && last.role === 'assistant') {
                next[next.length - 1] = { ...last, content: last.content + delta }
              }
              return next
            })
          },
          onToolCall: (toolName) => {
            if (mountedRef.current) setToolHint(`正在调用 ${toolName}…`)
          },
        })
        if (mountedRef.current) setToolHint(null)
      } catch (err) {
        if (!mountedRef.current) return
        if (isUnauthorizedError(err)) {
          // 和其他接口一致:401 统一交给全局处理,自动跳回登录页
          window.dispatchEvent(new Event('auth:unauthorized'))
          return
        }
        setError(friendlyChatError(err))
      } finally {
        if (mountedRef.current) {
          setRunning(false)
          setMessages((prev) => {
            const next = [...prev]
            const last = next[next.length - 1]
            if (last && last.role === 'assistant') {
              next[next.length - 1] = { ...last, streaming: false }
            }
            return next
          })
        }
      }
    },
    [running, token, messages, threadId],
  )

  const handleSend = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      const text = draft.trim()
      if (!text) return
      setDraft('')
      lastSentRef.current = text
      void send(text)
    },
    [draft, send],
  )

  const handleRetry = useCallback(() => {
    if (lastSentRef.current) void send(lastSentRef.current)
  }, [send])

  function handleNewThread() {
    if (running) return
    setMessages([])
    setThreadId(newThreadId())
    setError(null)
    setToolHint(null)
  }

  return (
    <div className="app-shell">
      <header className="app-header">
        <div>
          <p className="app-eyebrow">任务助手</p>
          <h1>
            和 AI 聊聊你的待办
            <span className="app-account">@{user?.username}</span>
          </h1>
        </div>
        <div className="header-actions">
          <Link className="btn btn-ghost" to="/">
            返回待办
          </Link>
          <button type="button" className="btn btn-ghost" onClick={handleNewThread} disabled={running}>
            新建对话
          </button>
        </div>
      </header>

      <section className="panel chat-panel">
        <div className="chat-list" ref={listRef} aria-live="polite">
          {messages.length === 0 ? (
            <div className="state-block">
              <p className="state-title">试试问一句</p>
              <p className="state-desc">比如「我现在还有什么没做完的？」</p>
            </div>
          ) : (
            messages.map((message) => (
              <div key={message.id} className={`chat-bubble chat-${message.role}`}>
                <span className="chat-role">{message.role === 'user' ? '我' : '助手'}</span>
                <p className={message.streaming && !message.content ? 'chat-typing' : undefined}>
                  {message.content || (message.streaming ? '思考中…' : message.content)}
                </p>
              </div>
            ))
          )}
          {toolHint ? <p className="chat-tool-hint">{toolHint}</p> : null}
        </div>

        {error ? (
          <div className="chat-error" role="alert">
            <p className="alert alert-error">{error}</p>
            {!running && lastSentRef.current ? (
              <button type="button" className="btn btn-ghost chat-retry" onClick={handleRetry}>
                重新发送
              </button>
            ) : null}
          </div>
        ) : null}

        <form className="chat-form" onSubmit={handleSend}>
          <input
            type="text"
            value={draft}
            maxLength={200}
            placeholder="问点什么，例如：我还有几件事没做完？"
            onChange={(event) => setDraft(event.target.value)}
            disabled={running}
          />
          <button type="submit" className="btn btn-primary" disabled={running || !draft.trim()}>
            {running ? '回复中…' : '发送'}
          </button>
        </form>
        <p className="muted chat-footnote">
          助手只读不写：回答基于你本人的待办数据；要改动请回待办页操作。
        </p>
      </section>
    </div>
  )
}
