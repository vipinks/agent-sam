/**
 * Verifies the turn-end diagnosis through the real loop, against a mocked provider — no network, no
 * keys.
 *
 * Three things are the point, and none of them is visible from the pure rules alone.
 *
 * The first is the provider contract itself, logged rather than assumed. What a stream actually
 * reports about its own ending is the whole basis of the mapping in `protocol/turn-end.ts`, so this
 * suite prints the raw values the parser extracts, per dialect, before it asserts anything about
 * them. A mapping keyed on a value no provider sends would pass its unit test and be wrong in the
 * app, and only an observed value can tell the difference.
 *
 * The second is that a reply the provider cut off ends the turn *with* something said about it: the
 * notice chunk arrives, and the turn's plan is written down with nothing left claiming to be in
 * progress. The chunks are fed through the real reducer and the real serializer, so what is asserted
 * is the transcript's contents rather than the loop's intentions.
 *
 * The third is the ordinary ending. A model that stopped on its own yields `model_stop` and no
 * notice at all — the card exists for the endings that need explaining, and a card under every
 * answer would be the noise that makes the real one invisible.
 */
import { strict as assert } from 'node:assert'
import {
  applyAgentChunk,
  currentEndNotice,
  endTurnPlan,
  type AgentTurn,
} from '../../app/components/workbench/agent-session'
import { rehydrateTranscript, serializeTranscript } from '../../app/components/workbench/session-transcript'
import { runAgentLoop } from '../../conveyor/modules/agent'
import { extractDelta } from '../../conveyor/modules/llm-engine'
import type { PlanStep } from '../../conveyor/protocol/plan'
import { AUTO_CONTINUE_MAX, TURN_END_CAUSES } from '../../conveyor/protocol/turn-end'

const results: string[] = []

/** Build a Response whose body is the given SSE text, chunked however the caller likes. */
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

/**
 * A response whose body breaks partway through, as a dropped connection does.
 *
 * The frame that got through is delivered first, so the failure lands mid-reply rather than before
 * it — which is the case the loop has to tell apart from a provider refusing the request.
 */
function brokenResponse(): Response {
  let delivered = 0
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"half a "}}]}\n\n'))
    },
    // The break lands after the frame above has been read, which is what a dropped connection looks
    // like from the reader's side: the bytes that made it through are delivered, and the next read
    // fails. Erroring the controller from `start` instead would discard the queued frame and model
    // the wrong event — a connection that died before the reply began.
    pull(controller) {
      delivered += 1
      if (delivered >= 1) controller.error(new Error('socket hang up'))
    },
  })
  return { ok: true, status: 200, body, text: async () => '' } as unknown as Response
}

/** One frame reporting where the reply ended, as both dialects send it. */
function stopFrame(reason: string, dialect: 'openai' | 'anthropic' = 'openai'): string {
  return dialect === 'anthropic'
    ? JSON.stringify({ type: 'message_delta', delta: { stop_reason: reason } })
    : JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] })
}

function proseFrames(text: string, reason: string, dialect: 'openai' | 'anthropic' = 'openai'): string[] {
  return [JSON.stringify({ choices: [{ delta: { content: text } }] }), stopFrame(reason, dialect), '[DONE]']
}

/**
 * A reply that says nothing: no prose, no tool call, and an ordinary finish reason.
 *
 * The shape the loop had no way to name. The model stopped, the provider reported `stop`, and the only
 * thing missing was the answer — so every piece of evidence the diagnosis collected was ordinary, and
 * the turn ended on whatever its last tool result had been with nothing on screen to say why.
 */
function silentFrames(): string[] {
  return [stopFrame('stop'), '[DONE]']
}

/** A reply asking for several tools at once, as one frame's fragment stream delivers the batch. */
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

/** A `set_plan` call that declares one step in progress and one pending. */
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

/**
 * A tool call whose arguments stop mid-JSON, with no finish reason to explain it.
 *
 * The provider never said why it stopped writing, so the only evidence left is the payload itself —
 * which is exactly the second half of the truncation rule.
 */
function cutToolCallFrames(callId: string): string[] {
  return [
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: 'write_file', arguments: '' } }],
          },
        },
      ],
    }),
    JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"x.tx' } }] } }] }),
    '[DONE]',
  ]
}

/** A provider that answers each request with the next scripted round. */
function scriptedFetch(
  rounds: Array<string[] | Response>,
  log: unknown[]
): (url: string, init: RequestInit) => Promise<Response> {
  let call = 0
  return async (_url: string, init: RequestInit) => {
    call += 1
    log.push(JSON.parse(String(init.body)))
    const round = rounds[Math.min(call - 1, rounds.length - 1)]
    // A scripted frame list is wrapped as an SSE body; anything else is handed over as it is, which
    // is how a body that breaks mid-stream gets into the run without a network.
    return Array.isArray(round) ? sseResponse(round) : round
  }
}

async function collect(iter: AsyncIterable<unknown>): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for await (const chunk of iter) out.push(chunk as Record<string, unknown>)
  return out
}

/** Run one scripted conversation through the real loop. */
async function runLoop(
  rounds: Array<string[] | Response>,
  /** A turn that has already spent its auto-continue budget, so no ending is picked up by the loop. */
  opts: { continuations?: number } = {}
): Promise<Array<Record<string, unknown>>> {
  const log: unknown[] = []
  return collect(
    runAgentLoop({
      providerId: 'deepseek',
      apiKey: 'test-key',
      model: 'test-model',
      // No folder is open: planning and diagnosis are not actions, so neither needs one.
      workspaceRoot: null,
      messages: [{ role: 'user', content: 'refactor the parser' }],
      autoApprove: false,
      signal: new AbortController().signal,
      fetchImpl: scriptedFetch(rounds, log) as never,
      continuations: opts.continuations,
    })
  )
}

/** Feed a run's chunks through the real reducer, end the turn, then freeze it the way a save does. */
function record(chunks: Array<Record<string, unknown>>): ReturnType<typeof serializeTranscript> {
  let turns: AgentTurn[] = [{ id: 'assistant-1', role: 'assistant', content: '', steps: [] }]
  for (const chunk of chunks) turns = applyAgentChunk(turns, 'assistant-1', chunk).turns
  return serializeTranscript({ turns: endTurnPlan(turns, 'assistant-1'), interrupted: false })
}

/** The last chunk's cause, whichever of the two endings it arrived as. */
function causeOf(chunks: Array<Record<string, unknown>>): unknown {
  return chunks.at(-1)?.cause
}

// ---------------------------------------------------------------- the observed contract

/**
 * Print the raw finish reasons the parser extracts, per dialect.
 *
 * The evidence for the mapping, produced rather than quoted: every value below is what
 * `extractDelta` returns for a frame shaped the way that provider documents, which is the whole
 * vocabulary `protocol/turn-end.ts` has to decide on. Logged before the assertions so a failure
 * still leaves the observed values in the output.
 */
function logObservedFinishReasons() {
  const observed = {
    openai: ['stop', 'tool_calls', 'length', 'content_filter', ''].map((reason) => ({
      reason,
      parsed: extractDelta('openai', stopFrame(reason))?.finishReason ?? null,
    })),
    anthropic: ['end_turn', 'max_tokens', 'tool_use', 'stop_sequence', 'refusal'].map((reason) => ({
      reason,
      parsed: extractDelta('anthropic', stopFrame(reason, 'anthropic'))?.finishReason ?? null,
    })),
    // A reply that ends without saying why: providers do this, and nothing here may read it as a
    // failure the user has to be told about.
    silent: [
      extractDelta('openai', '[DONE]')?.finishReason ?? null,
      extractDelta('openai', JSON.stringify({ choices: [{ delta: {}, finish_reason: null }] }))?.finishReason ?? null,
    ],
  }

  console.log('  finish_reason values observed through the parser (mocked provider):')
  for (const [dialect, values] of Object.entries(observed)) {
    console.log(`    ${dialect}: ${JSON.stringify(values)}`)
  }

  // Only the two the mapping keys on are carried through; an empty string is not a reason.
  assert.equal(observed.openai.find((v) => v.reason === 'length')?.parsed, 'length')
  assert.equal(observed.anthropic.find((v) => v.reason === 'max_tokens')?.parsed, 'max_tokens')
  assert.equal(observed.openai.find((v) => v.reason === '')?.parsed, null, 'an empty finish_reason is no reason')
  assert.deepEqual(observed.silent, [null, null], 'a reply with no finish_reason reports none')
  results.push('the observed finish_reason contract is logged, not assumed')
}

// ---------------------------------------------------------------- the loop's endings

async function cutOffByTheOutputLimit() {
  const steps: PlanStep[] = [
    { id: 'read', text: 'Read the parser', status: 'in_progress' },
    { id: 'tests', text: 'Add tests for it', status: 'pending' },
  ]

  // Run with the budget already spent. A cut-off reply mid-plan is now picked up again by the loop —
  // that is `tests/agent/auto-continue-test.ts`'s subject, and it is the ending a live long turn
  // usually has — so what is left to test here is the ending itself: the one a cut-off reply reaches
  // once the turn has nothing left to answer it with. Every assertion below is about that ending, and
  // none of them is about the policy that decides how the loop got to it.
  const chunks = await runLoop([planFrames('call_1', steps), proseFrames('The parser works by ', 'length')], {
    continuations: AUTO_CONTINUE_MAX,
  })

  assert.deepEqual(
    chunks.map((c) => c.type),
    ['tool_call_start', 'tool_result', 'plan', 'text_delta', 'turn_end', 'turn_end_notice'],
    `unexpected chunk sequence: ${JSON.stringify(chunks.map((c) => c.type))}`
  )

  // The diagnosis, and then the announcement: the cause is named on both, and the last thing the
  // turn says is that it stopped.
  assert.equal(causeOf(chunks.slice(0, -1)), 'truncated', 'the turn-end cause is the truncation')
  const notice = chunks.at(-1) as { cause?: unknown; resumable?: unknown }
  assert.equal(notice.cause, 'truncated')
  assert.equal(notice.resumable, true, 'a cut-off reply is something the user can continue')

  // And the turn's own record: the plan it declared is written down with nothing still running, and
  // the ending is stored with it. Both read back, because a conversation reopened tomorrow should
  // still say that its last answer stopped in the middle.
  const snapshot = record(chunks)
  assert.deepEqual(
    snapshot.turns[0].plan,
    [
      { id: 'read', text: 'Read the parser', status: 'interrupted' },
      { id: 'tests', text: 'Add tests for it', status: 'pending' },
    ],
    `a turn cut off mid-plan must record it as interrupted: ${JSON.stringify(snapshot.turns[0].plan)}`
  )
  assert.equal(snapshot.turns[0].endNotice?.cause, 'truncated', 'the ending is part of the record')

  // Read back from disk: the card still shows the reason and now offers the same Continue the
  // live ending did. The run is gone, but the conversation and the work left on the plan are not.
  const reopened = rehydrateTranscript(snapshot)
  assert.equal(currentEndNotice(reopened.turns)?.cause, 'truncated')
  assert.equal(currentEndNotice(reopened.turns)?.resumable, true, 'a stored notice still offers Continue')

  // The live turn, by contrast, is actionable — which is what the Continue button reads.
  let live: AgentTurn[] = [{ id: 'assistant-1', role: 'assistant', content: '', steps: [] }]
  for (const chunk of chunks) live = applyAgentChunk(live, 'assistant-1', chunk).turns
  assert.equal(currentEndNotice(live)?.resumable, true)

  results.push('a reply cut off at the output limit ends the turn with a notice and a reconciled plan')
}

async function cutOffMidPayload() {
  // No finish reason at all, and a tool call whose arguments stop mid-JSON. The provider said
  // nothing, so the payload is the only evidence there is — and half a tool call is not a call.
  const chunks = await runLoop([cutToolCallFrames('call_1')])

  assert.deepEqual(
    chunks.map((c) => c.type),
    ['turn_end', 'turn_end_notice'],
    `unexpected chunk sequence: ${JSON.stringify(chunks.map((c) => c.type))}`
  )
  assert.equal(causeOf(chunks.slice(0, -1)), 'truncated', 'a cut payload is a truncated reply')
  assert.equal((chunks.at(-1) as { resumable?: unknown }).resumable, true)
  // The half-written call is never announced as a call being made: it was never a call.
  assert.ok(!chunks.some((c) => c.type === 'tool_call_start'))

  results.push('a tool-call payload cut mid-JSON reads as truncated')
}

async function theReplyStopsArriving() {
  const chunks = await runLoop([brokenResponse()])

  assert.deepEqual(
    chunks.map((c) => c.type),
    ['text_delta', 'turn_end', 'turn_end_notice'],
    `unexpected chunk sequence: ${JSON.stringify(chunks.map((c) => c.type))}`
  )
  assert.equal(causeOf(chunks.slice(0, -1)), 'stream_error')
  const notice = chunks.at(-1) as { cause?: unknown; resumable?: unknown }
  assert.equal(notice.cause, 'stream_error')
  assert.equal(notice.resumable, true)

  // The half-reply that did arrive is kept, which is what makes continuing coherent rather than a
  // second attempt at a question the model has already half answered.
  assert.equal(chunks[0].text, 'half a ')

  results.push('a reply that stops arriving mid-stream ends the turn with a notice')
}

async function refusedRequestsStillThrow() {
  // A provider that refused the request never started a reply, so there is no turn to diagnose: the
  // error keeps its own code and its own wording rather than becoming a Continue card.
  const log: unknown[] = []
  const chunks: Array<Record<string, unknown>> = []
  let code: string | undefined

  try {
    for await (const chunk of runAgentLoop({
      providerId: 'deepseek',
      apiKey: 'test-key',
      model: 'test-model',
      workspaceRoot: null,
      messages: [{ role: 'user', content: 'hello' }],
      autoApprove: false,
      signal: new AbortController().signal,
      fetchImpl: scriptedFetch([new Response('{"error":{"message":"bad key"}}', { status: 401 })], log) as never,
    })) {
      chunks.push(chunk as Record<string, unknown>)
    }
  } catch (err) {
    code = (err as { code?: string }).code
  }

  assert.equal(code, 'AUTH_FAILED', 'a refused request stays a failure to report, not a turn to continue')
  assert.deepEqual(chunks, [], 'and nothing is announced about a reply that never began')
  assert.equal(log.length, 1, 'the request was made once and refused')

  results.push('a refused request still throws rather than ending a turn')
}

/** The closing marker every clean finish carries (Phase 50, D1): a plain stop without it is rescued. */
const CLOSING = '[[TURN-COMPLETE]]'

async function aCleanStopSaysSoAndShowsNothing() {
  const chunks = await runLoop([proseFrames(`The parser is fine.\n${CLOSING}`, 'stop')])

  assert.deepEqual(
    chunks.map((c) => c.type),
    ['text_delta', 'turn_end', 'done'],
    `unexpected chunk sequence: ${JSON.stringify(chunks.map((c) => c.type))}`
  )
  // Diagnosed all the same: the ordinary ending is a cause too, and it is the one the renderer must
  // be able to tell apart from the two that need a card.
  assert.equal(causeOf(chunks.slice(0, -1)), 'model_stop')
  assert.ok(!chunks.some((c) => c.type === 'turn_end_notice'), 'nothing to announce about a finished reply')

  const snapshot = record(chunks)
  assert.equal(snapshot.turns[0].endNotice, undefined, 'a clean stop is stored as no notice at all')
  assert.equal('endNotice' in (snapshot.turns[0] as object), false, 'and carries no key')
  // Read back the way a reopen reads it, so the assertion is on the card's own input.
  assert.equal(currentEndNotice(rehydrateTranscript(snapshot).turns), null, 'so a reopened conversation shows no card')

  results.push('a clean stop yields model_stop and no card')
}

async function aStopThatSaysNothingIsNamed() {
  // The ending the live signature had: the model stopped with an empty reply. Every other fact about
  // this turn is ordinary — no finish reason that means truncation, no cut payload, no broken stream —
  // so nothing but the empty reply itself can tell the user why the conversation went quiet. Before
  // this phase nothing did: the cause was `model_stop`, whose copy is deliberately null, and a notice
  // is emitted for that cause only when a plan is unfinished — so a silent stop with no plan ended as a
  // bare tool outcome with no card and no cause.
  const chunks = await runLoop([silentFrames()])

  assert.deepEqual(
    chunks.map((c) => c.type),
    ['turn_end', 'turn_end_notice', 'done'],
    `unexpected chunk sequence: ${JSON.stringify(chunks.map((c) => c.type))}`
  )
  assert.equal(causeOf(chunks.slice(0, -1)), 'empty_stop', 'the ending is named for what it was')
  const notice = chunks.at(-2) as { cause?: unknown; resumable?: unknown; unfinishedSteps?: unknown }
  assert.equal(notice.cause, 'empty_stop')
  assert.equal(notice.resumable, true, 'and there is something to continue: the answer never arrived')
  assert.equal(notice.unfinishedSteps, undefined, 'with no plan, the card is about the reply alone')

  // The record keeps it, so a reopened conversation says what happened rather than showing a turn that
  // merely stopped.
  const snapshot = record(chunks)
  assert.equal(snapshot.turns[0].endNotice?.cause, 'empty_stop', 'the ending is part of the record')
  const reopened = rehydrateTranscript(snapshot)
  assert.equal(currentEndNotice(reopened.turns)?.cause, 'empty_stop')
  assert.equal(currentEndNotice(reopened.turns)?.resumable, true, 'a stored notice still offers Continue')

  results.push('a reply that says nothing ends the turn with an empty-stop notice')
}

async function aReplyThatOnlyAsksForToolsIsNotASilentOne() {
  // The guard on the rule above, and the shape most assistant turns actually have: a model that asks
  // for a tool and writes no prose. Its text is empty, so a rule reading the text alone would call this
  // a silent stop — and the loop ends a reply that was cut short over whatever it asked for, so the very
  // call the model asked for would never run.
  const steps: PlanStep[] = [
    { id: 'read', text: 'Read the parser', status: 'done' },
    { id: 'edit', text: 'Change the table', status: 'pending' },
  ]

  // The budget is spent, so the run ends as soon as the declared plan meets a silent reply. What is
  // asserted is that the `set_plan` call ran on the way there.
  const chunks = await runLoop([planFrames('call_1', steps), silentFrames()], {
    continuations: AUTO_CONTINUE_MAX,
  })

  assert.deepEqual(
    chunks.filter((c) => c.type === 'tool_call_start' || c.type === 'plan').map((c) => c.type),
    ['tool_call_start', 'plan'],
    `a frame whose only content is a tool call must still be walked: ${JSON.stringify(chunks.map((c) => c.type))}`
  )
  // Only the second round was silent, so that is the ending — and the plan's unfinished steps ride on
  // its notice rather than on a card that would have had no way to say why.
  const notice = chunks.at(-2) as { cause?: unknown; unfinishedSteps?: unknown }
  assert.equal(notice.cause, 'empty_stop')
  assert.equal(notice.unfinishedSteps, 1)
  assert.ok(!chunks.some((c) => c.type === 'auto_continue'), 'and a spent budget is not nudged')

  results.push('a reply whose only content is a tool call still runs it, and is not a silent stop')
}

async function aPlanlessStopThatAnsweredSaysNothing() {
  // Three tool steps and then a closing answer carrying the closing marker: the turn ended on prose
  // written after its last tool result, and the sentinel's last non-empty line is the protocol's own
  // record that the model meant to stop there. Main used to card this shape on the tool count alone;
  // the fence is the closing text, and the marker is what makes the finish clean — no notice chunk,
  // and nothing stored on the turn for a reopened conversation to draw. (Without the marker this is
  // now the markerless tier's shape: one rescue and then the handback notice, pinned in
  // `tests/agent/closing-marker-test.ts` R1/R2.)
  const calls = Array.from({ length: 3 }, (_, index) => ({
    id: `read_${index}`,
    name: 'read_file',
    args: { path: `file-${index}.txt` },
  }))
  const chunks = await runLoop([batchToolFrames(calls), proseFrames(`I looked at the files.\n${CLOSING}`, 'stop')])

  assert.deepEqual(
    chunks.map((c) => c.type),
    [
      'tool_call_start',
      'tool_result',
      'tool_call_start',
      'tool_result',
      'tool_call_start',
      'tool_result',
      'text_delta',
      'turn_end',
      'done',
    ],
    `unexpected chunk sequence: ${JSON.stringify(chunks.map((c) => c.type))}`
  )
  assert.equal(causeOf(chunks.slice(0, -1)), 'model_stop', 'the reply itself was an ordinary stop')
  assert.ok(!chunks.some((c) => c.type === 'turn_end_notice'), 'a stop that ends in prose is not announced')
  assert.equal(record(chunks).turns[0].endNotice, undefined, 'and no notice is stored on the turn')

  results.push('a planless stop that ended in an answer says nothing at the finishTurn seam')
}

function everyCauseIsAccountedFor() {
  // The vocabulary is closed, and every cause has a case somewhere: a cause added later without one
  // would leave a transcript that could store an ending nothing knows how to word. `interrupted` is
  // exercised where an abort can be produced — the suite beside this one, which cancels a run
  // mid-stream — and `combo_failed` where a walk can exhaust a combo (`tests/combos/combo-failover-test.ts`).
  const seen = ['model_stop', 'empty_stop', 'truncated', 'stream_error', 'interrupted', 'combo_failed']
  assert.deepEqual([...TURN_END_CAUSES].sort(), [...seen].sort())
  results.push('the causes exercised here are the whole vocabulary')
}

async function main() {
  const suites: Array<[string, () => void | Promise<void>]> = [
    ['the observed finish_reason contract', logObservedFinishReasons],
    ['cut off at the output limit', cutOffByTheOutputLimit],
    ['cut off mid-payload', cutOffMidPayload],
    ['the reply stops arriving', theReplyStopsArriving],
    ['a refused request is not a dead turn', refusedRequestsStillThrow],
    ['a clean stop', aCleanStopSaysSoAndShowsNothing],
    ['a stop that says nothing', aStopThatSaysNothingIsNamed],
    ['a reply that only asks for tools', aReplyThatOnlyAsksForToolsIsNotASilentOne],
    ['a planless stop that answered', aPlanlessStopThatAnsweredSaysNothing],
    ['the cause vocabulary', everyCauseIsAccountedFor],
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
    console.error(`\n${failed} of ${suites.length} turn-end suite(s) failed`)
    process.exit(1)
  }
  console.log(`\nall ${suites.length} turn-end checks passed`)
}

void main()
