import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ChatSessionsProvider } from '@/app/components/workbench/chat-sessions-context'
import { ChatPanel } from '@/app/components/workbench/chat-panel'
import type { TranscriptSnapshot } from '@/conveyor/protocol/transcript'
import { CHAT_SESSIONS_STORE_ID, createBridgeStub, setActiveStub, stubStore, type BridgeStub } from './bridge-stub'

/**
 * What a send refused at the IPC boundary leaves on screen and in the transcript.
 *
 * The bricked session's failure was an `INVALID_INPUT` from conveyor's input validation: the whole
 * send rejected before any provider work, with the field path of the first schema issue carried in
 * the error envelope. The pane's error card and the stored `turn.error` are the two places the user
 * can still read after that, so both must carry the code — the contract the card branches on —
 * and the field path when the envelope provides it, rather than the envelope's generic sentence.
 *
 * Delivered as the transport delivers it: an error frame on the stream channel, rebuilt by the real
 * conveyor client into a `ConveyorError` whose `issues` are the frame's.
 */

const SESSION_ID = 'bbbbbbbb-2222-4222-8222-222222222222'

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
      title: 'a conversation that cannot be sent',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      providerId: 'deepseek',
      model: 'deepseek-chat',
    },
  ],
  activeSessionId: SESSION_ID,
}

/** Capture every transcript write, so the assertion is about what was persisted as well as drawn. */
function captureSaves(): {
  snapshots: TranscriptSnapshot[]
  saveTranscript: (input: unknown) => undefined
} {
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

function stubChat(saves: ReturnType<typeof captureSaves>): BridgeStub {
  const stub = createBridgeStub({ chatWithTools: () => undefined, saveTranscript: saves.saveTranscript })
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

/** Send one message and return the stream channel main's chunks would arrive on. */
async function startRun(stub: BridgeStub): Promise<string> {
  renderChat()
  await userEvent.type(await screen.findByLabelText('Message'), 'continue{Enter}')
  await waitFor(() => {
    if (!stub.calls.some((call) => call.channel === 'conveyor:stream:start')) throw new Error('no stream started')
  })
  const started = stub.calls.find((call) => call.channel === 'conveyor:stream:start')
  return `conveyor:stream:${started?.method}`
}

/** The stored turn whose error the pane wrote down, once the debounced save has persisted it. */
async function persistedError(snapshots: TranscriptSnapshot[]): Promise<string | undefined> {
  await waitFor(() => {
    if (!snapshots.some((snapshot) => snapshot.turns.some((turn) => turn.error !== undefined))) {
      throw new Error('the failed turn has not been persisted yet')
    }
  })
  return snapshots.flatMap((snapshot) => snapshot.turns.map((turn) => turn.error)).find((error) => error !== undefined)
}

describe('a send refused at the IPC boundary', () => {
  it('carries the code and the first issue path on the error card and in the stored turn', async () => {
    const saves = captureSaves()
    const stub = stubChat(saves)
    const channel = await startRun(stub)

    // The envelope conveyor sends for a rejected input: the code, its own sentence, and the schema
    // issues — here with a field path, as zod reports it.
    stub.emit(channel, {
      type: 'error',
      error: {
        code: 'INVALID_INPUT',
        message: 'Invalid input for agent.chatWithTools',
        issues: [
          { code: 'too_big', path: ['plan', 25, 'status'], message: 'Invalid option' },
          { code: 'invalid_type', path: ['messages', 0, 'content'], message: 'Invalid input' },
        ],
      },
    })

    const expected = 'The app refused this send before it reached the model (INVALID_INPUT at plan.25.status).'
    // The card the user reads under the bubble carries both facts.
    expect(await screen.findByText(expected)).toBeTruthy()
    // And the transcript keeps the same words, so a reopened conversation still says what was refused.
    expect(await persistedError(saves.snapshots)).toBe(expected)
    await screen.findByRole('button', { name: 'Send message' })
  })

  it('names the code alone when the envelope carries no issues', async () => {
    const saves = captureSaves()
    const stub = stubChat(saves)
    const channel = await startRun(stub)

    stub.emit(channel, {
      type: 'error',
      error: { code: 'INVALID_INPUT', message: 'Invalid input for agent.chatWithTools' },
    })

    const expected = 'The app refused this send before it reached the model (INVALID_INPUT).'
    expect(await screen.findByText(expected)).toBeTruthy()
    expect(await persistedError(saves.snapshots)).toBe(expected)
  })
})
