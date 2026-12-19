import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  applyAgentChunk,
  endTurn,
  type AgentTurn,
  type TurnEndNotice as TurnEndNoticeData,
} from '@/app/components/workbench/agent-session'
import { TurnEndNotice } from '@/app/components/workbench/turn-end-notice'
import { rehydrateTranscript, serializeTranscript } from '@/app/components/workbench/session-transcript'
import { ChatSessionsProvider } from '@/app/components/workbench/chat-sessions-context'
import { ChatPanel } from '@/app/components/workbench/chat-panel'
import { RESUME_MESSAGE } from '@/conveyor/protocol/turn-end'
import type { TranscriptSnapshot } from '@/conveyor/protocol/transcript'
import { CHAT_SESSIONS_STORE_ID, createBridgeStub, setActiveStub, stubStore, type BridgeStub } from './bridge-stub'

/**
 * The closing marker and the markerless handback, renderer half (D1/D4/R8).
 *
 * Main detects and strips the sentinel; the renderer never parses text. It trims the trailing marker
 * line from the turn only when `turn_end` carries main's closing flag, and it words the markerless
 * handback card the loop emits once the markerless tier's one rescue is spent. The recorded ending
 * wins over the mid-work card, so the two can never double-card.
 */

const SENTINEL = '[[TURN-COMPLETE]]'
const MARKERLESS_COPY = 'Stopped without a closing signal after its automatic continuations'
const MID_WORK_COPY = 'Ended mid-work: the model stopped after several steps without a plan'

/** Fold one chunk into a fresh assistant turn, the way the pane does. */
function applyOne(chunk: unknown, turnId = 'assistant-1'): { turns: AgentTurn[]; effect: unknown } {
  const start: AgentTurn[] = [{ id: turnId, role: 'assistant', content: '', steps: [] }]
  return applyAgentChunk(start, turnId, chunk)
}

describe('the renderer trims the trailing closing marker only when the flag says so (R8)', () => {
  it('trims the sentinel line when turn_end carries the closing flag', () => {
    let turns = applyOne({ type: 'text_delta', text: `All done.\n${SENTINEL}` }).turns
    const { turns: ended, effect } = applyAgentChunk(turns, 'assistant-1', {
      type: 'turn_end',
      cause: 'model_stop',
      closing: true,
    })
    turns = ended

    expect(turns[0].content).toBe('All done.')
    expect((effect as { turnEnd?: { cause?: string; closing?: boolean } }).turnEnd).toEqual({
      cause: 'model_stop',
      closing: true,
    })
  })

  it('leaves the text byte for byte alone when the flag is absent, even when it ends with the sentinel', () => {
    const content = `All done.\n${SENTINEL}`
    const turns = applyOne({ type: 'text_delta', text: content }).turns
    const { turns: ended, effect } = applyAgentChunk(turns, 'assistant-1', {
      type: 'turn_end',
      cause: 'model_stop',
    })

    expect(ended[0].content).toBe(content)
    expect((effect as { turnEnd?: { closing?: boolean } }).turnEnd?.closing).toBeUndefined()
  })

  it('trims only the trailing sentinel line, not a mention earlier in the prose', () => {
    const turns = applyOne({ type: 'text_delta', text: `We mention ${SENTINEL} here.\nFinal line.\n${SENTINEL}` }).turns
    const { turns: ended } = applyAgentChunk(turns, 'assistant-1', {
      type: 'turn_end',
      cause: 'model_stop',
      closing: true,
    })

    expect(ended[0].content).toBe(`We mention ${SENTINEL} here.\nFinal line.`)
  })

  it('leaves a flagged reply without a trailing sentinel unchanged', () => {
    const turns = applyOne({ type: 'text_delta', text: 'Nothing marked here.' }).turns
    const { turns: ended } = applyAgentChunk(turns, 'assistant-1', {
      type: 'turn_end',
      cause: 'model_stop',
      closing: true,
    })

    expect(ended[0].content).toBe('Nothing marked here.')
  })
})

describe('the markerless handback notice (D4)', () => {
  it('is worded renderer-side as stopping without a closing signal and offers Continue', async () => {
    const notice: TurnEndNoticeData = { cause: 'model_stop', resumable: true, markerless: true }
    let continued = 0
    render(<TurnEndNotice notice={notice} onContinue={() => (continued += 1)} />)

    expect(await screen.findByText(MARKERLESS_COPY)).toBeTruthy()
    expect(screen.queryByText(MID_WORK_COPY)).toBeNull()
    await userEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    expect(continued).toBe(1)
  })

  it('is recorded from the chunk, survives a reopen as resumable, and beats the mid-work card', () => {
    let turns = applyOne({ type: 'text_delta', text: `Still working on it.\n${SENTINEL}` }).turns
    // Three tool steps and prose after the last tool: the shape whose mid-work card is fenced out.
    for (const index of [0, 1, 2]) {
      const callId = `read-${index}`
      turns = applyAgentChunk(turns, 'assistant-1', {
        type: 'tool_call_start',
        callId,
        tool: 'read_file',
        args: { path: `file-${index}.txt` },
      }).turns
      turns = applyAgentChunk(turns, 'assistant-1', {
        type: 'tool_result',
        callId,
        tool: 'read_file',
        ok: true,
        output: 'contents',
      }).turns
    }
    turns = applyAgentChunk(turns, 'assistant-1', { type: 'text_delta', text: 'I am done now.' }).turns
    turns = applyAgentChunk(turns, 'assistant-1', {
      type: 'turn_end_notice',
      cause: 'model_stop',
      resumable: true,
      markerless: true,
    }).turns

    expect(turns[0].spokeAfterLastTool).toBe(true)
    expect(turns[0].endNotice).toEqual({ cause: 'model_stop', resumable: true, markerless: true })

    // A recorded ending wins over the pane's own turn-end pass: no mid-work card is stacked on it.
    const ended = endTurn(turns, 'assistant-1', 'model_stop')
    expect(ended[0].endNotice?.markerless).toBe(true)
    expect(ended[0].endNotice?.midWork).toBeUndefined()

    // The stored shape keeps the flag, and a reopened card re-derives Continue from it.
    const snapshot = serializeTranscript({ turns: ended, interrupted: false })
    expect(snapshot.turns[0].endNotice).toMatchObject({ cause: 'model_stop', markerless: true })
    const reopened = rehydrateTranscript(snapshot)
    expect(reopened.turns[0].endNotice?.markerless).toBe(true)
    expect(reopened.turns[0].endNotice?.resumable).toBe(true)
  })
})

// ---------------------------------------------------------------- the pane wiring

const SESSION_ID = 'cccccccc-3333-4333-8333-333333333333'
const VIEWPORT = { width: 900, height: 800 }

beforeAll(() => {
  const proto = HTMLElement.prototype as unknown as Record<string, number>
  for (const [property, value] of [
    ['offsetWidth', VIEWPORT.width],
    ['offsetHeight', VIEWPORT.height],
  ] as const) {
    Object.defineProperty(proto, property, { configurable: true, get: () => value })
  }
})

afterAll(() => {
  const proto = HTMLElement.prototype as unknown as Record<string, number>
  delete proto.offsetWidth
  delete proto.offsetHeight
})

const SESSION_STATE = {
  sessions: [
    {
      id: SESSION_ID,
      title: 'an existing conversation',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      providerId: 'deepseek',
      model: 'deepseek-chat',
    },
  ],
  activeSessionId: SESSION_ID,
}

function stubChat(overrides: Record<string, (input: unknown) => unknown> = {}): BridgeStub {
  const stub = createBridgeStub({ chatWithTools: () => undefined, ...overrides })
  stubStore(stub, CHAT_SESSIONS_STORE_ID, SESSION_STATE)
  setActiveStub(stub)
  return stub
}

function renderChat() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <ChatSessionsProvider>
        <ChatPanel />
      </ChatSessionsProvider>
    </QueryClientProvider>
  )
}

async function streamChannel(stub: BridgeStub): Promise<string> {
  await waitFor(() => {
    if (!stub.calls.some((call) => call.channel === 'conveyor:stream:start')) throw new Error('no stream started')
  })
  const started = stub.calls.find((call) => call.channel === 'conveyor:stream:start')
  return `conveyor:stream:${started?.method}`
}

async function startRun(stub: BridgeStub): Promise<string> {
  renderChat()
  await userEvent.type((await screen.findByLabelText('Message')) as HTMLTextAreaElement, 'refactor the parser{Enter}')
  return streamChannel(stub)
}

function chunk(stub: BridgeStub, channel: string, value: unknown): void {
  stub.emit(channel, { type: 'data', value })
}

function captureSaves(): { snapshots: TranscriptSnapshot[]; saveTranscript: (input: unknown) => undefined } {
  const snapshots: TranscriptSnapshot[] = []
  return {
    snapshots,
    saveTranscript: (input: unknown) => {
      const { snapshot } = input as { snapshot: TranscriptSnapshot }
      snapshots.push(snapshot)
      return undefined
    },
  }
}

function emitToolWork(stub: BridgeStub, channel: string, count: number): void {
  const calls = Array.from({ length: count }, (_, index) => ({
    callId: `read-${index}`,
    tool: 'read_file',
    args: { path: `file-${index}.txt` },
  }))
  for (const call of calls) chunk(stub, channel, { type: 'tool_call_start', ...call })
  for (const call of calls) chunk(stub, channel, { type: 'tool_result', ...call, ok: true, output: 'contents' })
}

describe('the pane wiring', () => {
  it('shows the markerless handback card regardless of the prose fence, and Continue resumes', async () => {
    const saves = captureSaves()
    const stub = stubChat({ saveTranscript: saves.saveTranscript })
    const channel = await startRun(stub)

    // Three tool steps, then prose after the last tool — the mid-work card's fence is set.
    emitToolWork(stub, channel, 3)
    chunk(stub, channel, { type: 'text_delta', text: 'I am done now.' })
    chunk(stub, channel, { type: 'turn_end', cause: 'model_stop' })
    chunk(stub, channel, { type: 'turn_end_notice', cause: 'model_stop', resumable: true, markerless: true })
    chunk(stub, channel, { type: 'done', reason: 'complete', steps: 4 })
    stub.emit(channel, { type: 'end' })

    expect(await screen.findByText(MARKERLESS_COPY)).toBeTruthy()
    expect(screen.queryByText(MID_WORK_COPY)).toBeNull()
    expect(await screen.findByRole('button', { name: 'Continue' })).toBeTruthy()

    await waitFor(() => {
      const saved = saves.snapshots.some((snapshot) =>
        snapshot.turns.some((turn) => turn.endNotice?.markerless === true && turn.endNotice.midWork !== true)
      )
      if (!saved) throw new Error('the markerless notice has not been persisted yet')
    })

    await userEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(stub.calls.filter((call) => call.channel === 'conveyor:stream:start').length).toBe(2))
    const started = stub.calls.filter((call) => call.channel === 'conveyor:stream:start')[1]
    const input = (started.args[0] as { input?: { messages?: Array<{ role: string; content: string }> } }).input
    expect(input?.messages?.at(-1)).toEqual({ role: 'user', content: RESUME_MESSAGE })
  })

  it('records the closing reply without its trailing sentinel', async () => {
    const saves = captureSaves()
    const stub = stubChat({ saveTranscript: saves.saveTranscript })
    const channel = await startRun(stub)

    chunk(stub, channel, { type: 'text_delta', text: `All done.\n${SENTINEL}` })
    chunk(stub, channel, { type: 'turn_end', cause: 'model_stop', closing: true })
    chunk(stub, channel, { type: 'done', reason: 'complete', steps: 1 })
    stub.emit(channel, { type: 'end' })

    await waitFor(() => {
      const saved = saves.snapshots.some((snapshot) =>
        snapshot.turns.some((turn) => turn.role === 'assistant' && turn.content === 'All done.')
      )
      if (!saved) throw new Error('the trimmed turn has not been persisted yet')
    })
    expect(await screen.findByText('All done.')).toBeTruthy()
    expect(screen.queryByText(SENTINEL)).toBeNull()
    expect(screen.queryByLabelText('Turn ended early')).toBeNull()
  })
})
