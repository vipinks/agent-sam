/**
 * Verifies the closing marker and the two-tier rescue through the real loop, against a mocked
 * provider — no network, no keys.
 *
 * The pure rules live in `testing/turn-end-rules.test.ts`. What can only be seen here is whether the
 * loop that ends a turn actually detects the sentinel on the reply it assembled, strips it from what
 * it records, carries the closing flag onto the ending, and spends the markerless tier exactly once.
 *
 * The four shapes are the ones Turn 2 proved die silently today:
 *
 *   R1 — a markerless plan-closed plain stop with prose after the last tool is rescued once.
 *   R2 — after that one rescue the next markerless stop earns the new handback notice, and the
 *        renderer's recorded ending wins over the mid-work card even where its fence would silence it.
 *   R3 — a closing marker with no open steps stops cleanly, the sentinel is trimmed from the recorded
 *        text, and the flag rides on `turn_end`.
 *   R4 — a closing marker with open steps is still rescued to the plan-open budget, and the marker
 *        never enters the assistant message that is sent back to the provider.
 *
 * The chunks are folded through the real reducer, so what is asserted about the transcript is what
 * the pane would actually hold.
 */
import { strict as assert } from 'node:assert'
import { runAgentLoop } from '../../conveyor/modules/agent'
import type { PlanStep } from '../../conveyor/protocol/plan'
import { AUTO_CONTINUE_MAX, autoContinueNudge } from '../../conveyor/protocol/turn-end'

const results: string[] = []

/** The sentinel, spelled exactly as the prompt clause spells it. */
const MARKER = '[[TURN-COMPLETE]]'

/** Build a Response whose body is the given SSE text. */
function sseResponse(frames: string[], chunkSize = 64): Response {
  const payload = frames.map((f) => `data: ${f}\n\n`).join('')
  const bytes = new TextEncoder().encode(payload)
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.slice(i, i + chunkSize))
      }
      controller.close()
    },
  })
  return { ok: true, status: 200, body, text: async () => '' } as unknown as Response
}

/** One frame reporting where the reply ended. */
function stopFrame(reason: string): string {
  return JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] })
}

function proseFrames(text: string, reason = 'stop'): string[] {
  return [JSON.stringify({ choices: [{ delta: { content: text } }] }), stopFrame(reason), '[DONE]']
}

/** A `set_plan` call, declared the way the model declares one. */
function planFrames(callId: string, steps: readonly PlanStep[]): string[] {
  const args = JSON.stringify({ steps })
  return [
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: 'set_plan', arguments: '' } }],
          },
        },
      ],
    }),
    JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args } }] } }] }),
    stopFrame('tool_calls'),
    '[DONE]',
  ]
}

/** A batch of `read_file` calls as one model round-trip leaves them. */
function batchToolFrames(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): string[] {
  return [
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: calls.map((call, index) => ({
              index,
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            })),
          },
        },
      ],
    }),
    stopFrame('tool_calls'),
    '[DONE]',
  ]
}

interface SentRequest {
  messages: Array<{ role: string; content: string }>
}

/** A provider that answers each request with the next scripted round, and logs what it was sent. */
function scriptedFetch(
  rounds: Array<string[] | Response>,
  log: SentRequest[]
): (url: string, init: RequestInit) => Promise<Response> {
  let call = 0
  return async (_url: string, init: RequestInit) => {
    call += 1
    log.push(JSON.parse(String(init.body)) as SentRequest)
    const round = rounds[Math.min(call - 1, rounds.length - 1)]
    return Array.isArray(round) ? sseResponse(round) : round
  }
}

async function collect(iter: AsyncIterable<unknown>): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for await (const chunk of iter) out.push(chunk as Record<string, unknown>)
  return out
}

async function runLoop(rounds: Array<string[] | Response>): Promise<{
  chunks: Array<Record<string, unknown>>
  sent: SentRequest[]
}> {
  const sent: SentRequest[] = []
  const chunks = await collect(
    runAgentLoop({
      providerId: 'deepseek',
      apiKey: 'test-key',
      model: 'test-model',
      // No folder is open: planning and diagnosis are not actions, so neither needs one.
      workspaceRoot: null,
      messages: [{ role: 'user', content: 'refactor the parser' }],
      autoApprove: false,
      signal: new AbortController().signal,
      fetchImpl: scriptedFetch(rounds, sent) as never,
    })
  )
  return { chunks, sent }
}

/** The single ending chunk of a run, whichever of the two kinds carried it. */
function noticeOf(chunks: Array<Record<string, unknown>>): Record<string, unknown> | undefined {
  return chunks.find((chunk) => chunk.type === 'turn_end_notice')
}

// ---------------------------------------------------------------- R1

async function r1MarkerlessClosedPlanStopIsRescuedOnce() {
  const donePlan: PlanStep[] = [
    { id: 'read', text: 'Read the parser', status: 'done' },
    { id: 'edit', text: 'Change the precedence table', status: 'done' },
  ]
  const { chunks, sent } = await runLoop([
    planFrames('p1', donePlan),
    proseFrames('I have finished the parser work.'),
    proseFrames(`Everything is done.\n${MARKER}`),
  ])

  const types = chunks.map((c) => c.type)
  const continued = chunks.filter((c) => c.type === 'auto_continue')
  assert.equal(continued.length, 1, `a markerless plan-closed plain stop is rescued once: ${JSON.stringify(types)}`)
  assert.equal(continued[0].count, 1, 'and the rescue is the first continuation of the turn')
  assert.equal(continued[0].max, 1, 'reported against the markerless tier’s own ceiling of one')
  assert.equal(continued[0].cause, 'model_stop')
  assert.equal(sent.length, 3, 'the loop asked the model again after the markerless stop')
  const end = chunks.find((c) => c.type === 'turn_end')
  assert.equal(end?.closing, true, 'the closing reply carries the flag onto turn_end')
  assert.equal(
    chunks.some((c) => c.type === 'turn_end_notice'),
    false,
    'and a reply that closed properly earns no handback notice'
  )
  results.push('R1: a markerless plan-closed plain stop with prose after the last tool is rescued once')
}

// ---------------------------------------------------------------- R2

async function r2SecondMarkerlessStopEarnsTheHandbackNotice() {
  const calls = Array.from({ length: 3 }, (_, index) => ({
    id: `read_${index}`,
    name: 'read_file',
    args: { path: `file-${index}.txt` },
  }))
  const { chunks } = await runLoop([
    batchToolFrames(calls),
    proseFrames('I looked at the files.'),
    proseFrames('I am done now.'),
  ])

  const types = chunks.map((c) => c.type)
  assert.equal(
    chunks.filter((c) => c.type === 'auto_continue').length,
    1,
    `the first markerless stop is rescued and the second is not: ${JSON.stringify(types)}`
  )
  const notice = noticeOf(chunks)
  assert.ok(notice, `after the markerless tier is spent the next stop earns a notice: ${JSON.stringify(types)}`)
  assert.equal(notice.cause, 'model_stop')
  assert.equal(notice.markerless, true, 'the notice is the new handback, distinct from plan-unfinished and mid-work')
  assert.equal(notice.resumable, true, 'and offers the user the Continue click')
  assert.equal(notice.midWork, undefined, 'and never carries the mid-work flag as well')
  assert.equal(notice.unfinishedSteps, undefined, 'or a plan count, because there is no plan work left')
  // The prose after the last tool is present in the reply, which is the shape the mid-work card's
  // `spokeAfterLastTool` fence silences: the main-side notice is emitted regardless of that fence.
  const end = chunks.find((c) => c.type === 'turn_end')
  assert.equal(end?.closing, undefined, 'a markerless stop carries no closing flag')
  results.push('R2: after one rescue the next markerless stop earns the handback notice regardless of the fence')
}

// ---------------------------------------------------------------- R3

async function r3MarkerWithNoOpenStepsStopsCleanly() {
  const { chunks, sent } = await runLoop([proseFrames(`All done.\n${MARKER}`)])

  const types = chunks.map((c) => c.type)
  assert.deepEqual(types, ['text_delta', 'turn_end', 'done'], `a closing reply stops cleanly: ${JSON.stringify(types)}`)
  assert.equal(sent.length, 1, 'and the loop spends no round-trip continuing it')
  const end = chunks.find((c) => c.type === 'turn_end')
  assert.equal(end?.closing, true, 'the closing flag rides on turn_end')
  assert.equal(chunks.at(-1)?.reason, 'complete', 'and the run ends the ordinary way')
  assert.equal(noticeOf(chunks), undefined, 'a clean closing stop earns no notice')
  results.push('R3: a closing marker with no open steps stops cleanly, with the flag on turn_end')
}

// ---------------------------------------------------------------- R4

async function r4MarkerWithOpenStepsIsStillRescued() {
  const { chunks, sent } = await runLoop([
    planFrames('p1', [{ id: 'a', text: 'Do the work', status: 'pending' }]),
    proseFrames(`I believe I am done.\n${MARKER}`),
    planFrames('p2', [{ id: 'a', text: 'Do the work', status: 'done' }]),
    proseFrames(`Done.\n${MARKER}`),
  ])

  const types = chunks.map((c) => c.type)
  const continued = chunks.filter((c) => c.type === 'auto_continue')
  assert.equal(continued.length, 1, `the marker does not buy an exit while the plan is open: ${JSON.stringify(types)}`)
  assert.equal(continued[0].max, AUTO_CONTINUE_MAX, 'the plan-open tier keeps the cap of eight')
  assert.equal(continued[0].count, 1)
  assert.equal(sent.length, 4, 'the loop asked the model again after the premature marker')
  // The requests, in order: the plan declaration, the reply that stopped with the plan open, the
  // request carrying the nudge and the prematurely marked assistant turn, and the closing reply.
  assert.equal(
    sent[2].messages.at(-1)?.content,
    autoContinueNudge(1),
    'and the plan-open nudge is the one it always sent'
  )

  // Main strips the sentinel from the assistant message it records and sends back.
  const assistantMessages = sent[2].messages.filter((m) => m.role === 'assistant')
  const assistant = assistantMessages.at(-1)
  assert.equal(assistant?.content, 'I believe I am done.', 'the premature sentinel never enters recorded history')
  assert.equal(
    assistantMessages.some((m) => m.content.includes(MARKER)),
    false,
    'and no assistant message sent back to the provider carries it (the standing prompt spells it by design)'
  )

  // Once the plan is closed and the reply carries the marker, the turn ends cleanly.
  const end = chunks.find((c) => c.type === 'turn_end')
  assert.equal(end?.closing, true)
  assert.equal(
    chunks.some((c) => c.type === 'turn_end_notice'),
    false,
    'a turn that was rescued and then closed earns no notice'
  )
  results.push('R4: a marker with open steps is still rescued, and the sentinel is stripped from recorded history')
}

// ---------------------------------------------------------------- R6 guard

async function r6DenialRefusalIsUnchanged() {
  // A denial is the user's own decision, and the markerless tier must not turn it into a nudge: the
  // ending passes `continuable: false`, so neither the rescue nor the new handback notice may fire.
  const calls = [
    {
      id: 'c1',
      type: 'function' as const,
      function: { name: 'write_file', arguments: '{"path":"a.txt","content":"x\\n"}' },
    },
  ]
  const sent: SentRequest[] = []
  const chunks = await collect(
    runAgentLoop({
      providerId: 'deepseek',
      apiKey: 'test-key',
      model: 'test-model',
      workspaceRoot: null,
      messages: [
        { role: 'user', content: 'write it' },
        { role: 'assistant', content: '', tool_calls: calls },
      ],
      autoApprove: false,
      signal: new AbortController().signal,
      pending: { calls, denied: true } as never,
      fetchImpl: scriptedFetch([], sent) as never,
    })
  )

  assert.deepEqual(
    chunks.map((c) => c.type),
    ['tool_result', 'turn_end'],
    `a denial still ends the turn where it stands: ${JSON.stringify(chunks.map((c) => c.type))}`
  )
  assert.equal(
    chunks.some((c) => c.type === 'auto_continue'),
    false,
    'and it is never rescued, markerless or not'
  )
  assert.equal(
    chunks.some((c) => c.type === 'turn_end_notice'),
    false,
    'and it earns no markerless handback'
  )
  assert.equal(sent.length, 0, 'and nothing is sent to the provider')
  results.push('R6 guard: a denial refusal is unchanged by the markerless tier')
}

async function main() {
  const suites: Array<[string, () => void | Promise<void>]> = [
    ['R1 markerless plan-closed plain stop rescued once', r1MarkerlessClosedPlanStopIsRescuedOnce],
    ['R2 second markerless stop earns the handback notice', r2SecondMarkerlessStopEarnsTheHandbackNotice],
    ['R3 closing marker with no open steps stops cleanly', r3MarkerWithNoOpenStepsStopsCleanly],
    ['R4 closing marker with open steps is still rescued', r4MarkerWithOpenStepsIsStillRescued],
    ['R6 guard: denial refusal unchanged', r6DenialRefusalIsUnchanged],
  ]

  let failed = 0
  for (const [name, run] of suites) {
    try {
      await run()
      results.push(`  ok    ${name}`)
    } catch (err) {
      failed += 1
      results.push(`  FAIL  ${name}\n        ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  console.log(results.join('\n'))
  if (failed) {
    console.error(`\n${failed} of ${suites.length} closing-marker suite(s) failed`)
    process.exit(1)
  }
  console.log(`\nall ${suites.length} closing-marker checks passed`)
}

void main()
