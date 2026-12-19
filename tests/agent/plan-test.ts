/**
 * Verifies the `set_plan` tool through the loop and into the transcript — no network, no keys.
 *
 * Two properties are the point of this suite, and neither is visible from the pure rules alone.
 *
 * The first is that `set_plan` is never gated. It touches no file, no shell and no network, so a
 * pause in front of it would be a consent dialog with nothing behind it — and a consent dialog with
 * nothing behind it is how a user is trained to click through the ones that matter. The mocked
 * provider declares a plan with the approval gate armed (`autoApprove: false`) and the chunk
 * sequence is asserted to contain no pause.
 *
 * The second is what the turn records. A plan declares work that is happening *now*, so a turn that
 * ends with a step still in progress must be recorded as interrupted: the transcript is read back
 * after a restart, and a stored plan claiming to be running in a process that has restarted is a
 * claim the app cannot support. The chunks are therefore fed through the real reducer and the real
 * serializer, so what is asserted is the file's contents rather than the loop's intentions.
 */
import { strict as assert } from 'node:assert'
import { applyAgentChunk, currentPlan, endTurnPlan, type AgentTurn } from '../../app/components/workbench/agent-session'
import { rehydrateTranscript, serializeTranscript } from '../../app/components/workbench/session-transcript'
import { agentModule, executeTool, needsApproval, runAgentLoop } from '../../conveyor/modules/agent'
import { renderExport } from '../../conveyor/protocol/export'
import { MAX_PLAN_STEPS, type PlanStep } from '../../conveyor/protocol/plan'
import { TRANSCRIPT_VERSION, type TranscriptSnapshot } from '../../conveyor/protocol/transcript'
import { AUTO_CONTINUE_MAX, planUnfinishedNotice, unfinishedPlanSteps } from '../../conveyor/protocol/turn-end'

const results: string[] = []

/** The closing marker every clean finish carries (Phase 50, D1): a plain stop without it is rescued. */
const CLOSING = '[[TURN-COMPLETE]]'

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
 * A `set_plan` call spread across frames, with its arguments split mid-string.
 *
 * Deliberately fragmented: the loop accumulates a call's id, name and arguments from separate
 * frames, and a plan is the one tool whose arguments are a structure rather than a path, so this is
 * where a fragmenting bug would show as a plan of one step with truncated text.
 */
function planCallFrames(callId: string, steps: readonly PlanStep[], replace = false): string[] {
  const args = JSON.stringify(replace ? { steps, replace: true } : { steps })
  const half = Math.floor(args.length / 2)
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
    JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, half) } }] } }],
    }),
    JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(half) } }] } }],
    }),
    '[DONE]',
  ]
}

/** A round-trip that answers with prose, which is what ends the loop. */
function proseFrames(text: string): string[] {
  return [JSON.stringify({ choices: [{ delta: { content: text } }] }), '[DONE]']
}

/**
 * A `write_file` call, which is the one that needs consent: the run stops on it and hands the turn back.
 *
 * Sent whole in one delta rather than fragmented — the fragments are the plan suite's own subject
 * above, and what this call is here to do is reach the gate so a pause exists to resume from.
 */
function writeCallFrames(callId: string, path: string): string[] {
  return [
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: 'function',
                function: { name: 'write_file', arguments: JSON.stringify({ path, content: 'x\n' }) },
              },
            ],
          },
        },
      ],
    }),
    '[DONE]',
  ]
}

/** A provider that answers each request with the next scripted round. */
function scriptedFetch(rounds: string[][], log: unknown[]): (url: string, init: RequestInit) => Promise<Response> {
  let call = 0
  return async (_url: string, init: RequestInit) => {
    call += 1
    log.push(JSON.parse(String(init.body)))
    const frames = rounds[Math.min(call - 1, rounds.length - 1)]
    return sseResponse(frames)
  }
}

async function collect(iter: AsyncIterable<unknown>): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for await (const chunk of iter) out.push(chunk as Record<string, unknown>)
  return out
}

/** Run one scripted conversation through the real loop, with the approval gate armed. */
async function runLoop(
  rounds: string[][],
  options: { plan?: PlanStep[]; messages?: Array<{ role: 'user'; content: string }>; log?: unknown[] } = {}
): Promise<Array<Record<string, unknown>>> {
  const log = options.log ?? []
  return collect(
    runAgentLoop({
      providerId: 'deepseek',
      apiKey: 'test-key',
      model: 'test-model',
      // No folder is open: planning is not an action, so it must not need one.
      workspaceRoot: null,
      messages: options.messages ?? [{ role: 'user', content: 'refactor the parser' }],
      autoApprove: false,
      signal: new AbortController().signal,
      ...(options.plan ? { plan: options.plan } : {}),
      fetchImpl: scriptedFetch(rounds, log) as never,
    })
  )
}

/**
 * Validate one send payload against the input schema main registers for `chatWithTools`.
 *
 * The schema is read off the module record rather than rebuilt here: a copy of the schema would be a
 * test of the copy, and the boundary that bricks a send is the one conveyor runs before the handler.
 * `undefined` means the schema accepted the payload; anything else is the issues it reported.
 */
async function chatWithToolsIssues(payload: unknown): Promise<readonly unknown[] | undefined> {
  const schema = agentModule.record.chatWithTools.input
  assert.ok(schema, 'the chatWithTools stream declares its input schema')
  const result = await schema['~standard'].validate(payload)
  return result.issues
}

/**
 * Validate one resume payload against the input schema main registers for `resume`.
 *
 * Read off the module record for the same reason as the send's: a copy of the schema would be a test
 * of the copy, and the boundary that refuses a paused session's answer to its card is the one conveyor
 * runs before the handler. `undefined` means the schema accepted the payload; anything else is the
 * issues it reported.
 */
async function resumeIssues(payload: unknown): Promise<readonly unknown[] | undefined> {
  const schema = agentModule.record.resume.input
  assert.ok(schema, 'the resume stream declares its input schema')
  const result = await schema['~standard'].validate(payload)
  return result.issues
}

/**
 * Feed a run's chunks through the real reducer, end the turn, then freeze it the way a save does.
 *
 * Three real steps, in the order the pane performs them: chunks accumulate on the turn, the turn end
 * reconciles a plan that still claims to be running, and the serializer writes what is left. Anything
 * less would assert a plan the app never produces.
 */
function record(chunks: Array<Record<string, unknown>>): ReturnType<typeof serializeTranscript> {
  let turns: AgentTurn[] = [{ id: 'assistant-1', role: 'assistant', content: '', steps: [] }]
  for (const chunk of chunks) turns = applyAgentChunk(turns, 'assistant-1', chunk).turns
  return serializeTranscript({ turns: endTurnPlan(turns, 'assistant-1'), interrupted: false })
}

const DECLARED: PlanStep[] = [
  { id: 'read', text: 'Read the parser', status: 'in_progress' },
  { id: 'tests', text: 'Add tests for it', status: 'pending' },
]

async function declaredPlan() {
  const chunks = await runLoop([planCallFrames('call_1', DECLARED), proseFrames('Planned.')])

  // The declaration reaches the renderer in the order it happened — the call, its result, then the plan
  // it carried — and the round-trip after it is prose, which is the model stopping.
  assert.deepEqual(
    chunks.slice(0, 3).map((c) => c.type),
    ['tool_call_start', 'tool_result', 'plan'],
    `unexpected chunk sequence: ${JSON.stringify(chunks.map((c) => c.type))}`
  )

  // The ending of a turn that stops with steps still open is bounded auto-continue: the mock answers
  // every request with the same prose, so the loop nudges it the whole budget and then hands the turn
  // back with the notice. Asserted here because the plan it declared is the reason — which is the same
  // fact this suite has always been about, seen at the other end of the turn.
  assert.equal(
    chunks.filter((c) => c.type === 'auto_continue').length,
    AUTO_CONTINUE_MAX,
    'a plan left unfinished is nudged for the whole budget before the card goes up'
  )
  assert.deepEqual(
    chunks.slice(-3).map((c) => c.type),
    ['turn_end', 'turn_end_notice', 'done'],
    'and the notice lands between the ending and the done, after the last continuation'
  )

  const notice = chunks.find((c) => c.type === 'turn_end_notice')
  assert.equal((notice?.unfinishedSteps as number) ?? null, 2, 'and it names the two steps the turn left open')

  // The exemption, asserted rather than assumed: an ungated call is the whole reason a plan can be
  // declared mid-turn without the run stopping to ask.
  assert.equal(needsApproval('set_plan'), false, 'set_plan touches nothing, so nothing needs consent')
  assert.ok(!chunks.some((c) => c.type === 'awaiting_approval'), 'a plan declaration must never pause for approval')

  // The call was assembled from fragments and answered as a success.
  assert.equal(chunks[0].tool, 'set_plan')
  assert.equal(chunks[1].ok, true, `set_plan should have been accepted: ${String(chunks[1].output)}`)

  // The chunk carries the plan itself, in the model's order, with its statuses intact.
  const plan = chunks[2].plan as PlanStep[]
  assert.deepEqual(plan, DECLARED, `the plan chunk must carry the declared plan: ${JSON.stringify(plan)}`)

  // And the turn stores it. The model finished its answer, but a step it left in progress is work
  // that is not happening any more — the turn is over, so the record says interrupted.
  const snapshot = record(chunks)
  assert.equal(snapshot.version, TRANSCRIPT_VERSION, 'storing a plan must not move the transcript version')

  // The turn was live as `in_progress` first: the reconcile above happens at the turn end, and a plan
  // that read as interrupted from the moment it arrived would be a checklist that never shows work
  // in flight. Read from the chunks before the ending: the first `turn_end` is where the turn stops
  // running, and a plan still `in_progress` past its notice would be the defect that notice exists to
  // correct — the reducer settles plan and steps together on every ending path, not only this suite's.
  const live = chunks
    .slice(
      0,
      chunks.findIndex((chunk) => chunk.type === 'turn_end')
    )
    .reduce<AgentTurn[]>(
      (turns, chunk) => applyAgentChunk(turns, 'assistant-1', chunk).turns,
      [{ id: 'assistant-1', role: 'assistant', content: '', steps: [] }]
    )
  assert.equal(live[0].plan?.[0].status, 'in_progress', 'the plan is live while the turn is running')
  assert.deepEqual(
    snapshot.turns[0].plan,
    [
      { id: 'read', text: 'Read the parser', status: 'interrupted' },
      { id: 'tests', text: 'Add tests for it', status: 'pending' },
    ],
    `a turn that ended mid-plan must record it as interrupted: ${JSON.stringify(snapshot.turns[0].plan)}`
  )

  // And it survives the round trip a session load performs.
  assert.deepEqual(rehydrateTranscript(snapshot).turns[0].plan, snapshot.turns[0].plan, 'a stored plan reads back')
}

async function mergedDeclarations() {
  const chunks = await runLoop([
    planCallFrames('call_1', DECLARED),
    // The second declaration updates one id, omits the other, and adds a new one: an update must
    // update, must not drop what it left out, and must append what it added.
    planCallFrames('call_2', [
      { id: 'read', text: 'Read the parser', status: 'done' },
      { id: 'ship', text: 'Summarise the change', status: 'pending' },
    ]),
    proseFrames('Done.'),
  ])

  const plans = chunks.filter((c) => c.type === 'plan').map((c) => c.plan as PlanStep[])
  assert.equal(plans.length, 2, 'each declaration yields a chunk')
  assert.deepEqual(
    plans[1].map((s) => [s.id, s.status]),
    [
      ['read', 'done'],
      ['tests', 'pending'],
      ['ship', 'pending'],
    ],
    `the second chunk must carry the merged plan: ${JSON.stringify(plans[1])}`
  )

  // The turn's own record is the merged result, with the step left in progress reconciled away.
  assert.deepEqual(
    record(chunks).turns[0].plan?.map((s) => s.status),
    ['done', 'pending', 'pending']
  )
}

/**
 * A plan whose steps all finished, kept as a record after it stops being a panel.
 *
 * The pane no longer draws a completed plan above the composer once no turn is using it. What must not
 * follow from that is the plan leaving the transcript or an export: the screen stopped showing it, the
 * conversation did not stop having had one. Freezing and reading back is where that claim lives — the
 * serializer is what a save writes, and the JSON export is the snapshot the app holds.
 */
async function completedPlanStaysInTheRecord() {
  const finished: PlanStep[] = [
    { id: 'read', text: 'Read the parser', status: 'done' },
    { id: 'tests', text: 'Add tests for it', status: 'done' },
  ]

  const chunks = await runLoop([planCallFrames('call_1', finished), proseFrames(`Both done.\n${CLOSING}`)])
  const snapshot = record(chunks)

  assert.deepEqual(snapshot.turns[0].plan, finished, 'a finished plan is still written to the transcript')
  assert.equal(snapshot.version, TRANSCRIPT_VERSION, 'hiding a finished plan must not move the transcript version')

  // The round trip a session load performs, unchanged by what the pane chooses to draw.
  assert.deepEqual(rehydrateTranscript(snapshot).turns[0].plan, finished, 'a finished plan reads back')

  const exported = JSON.parse(
    renderExport(snapshot, { title: 'refactor the parser', format: 'json' })
  ) as TranscriptSnapshot
  assert.deepEqual(exported.turns[0].plan, finished, 'a finished plan stays in the export')
}

async function planStaysAbsent() {
  // An empty list is not an empty checklist: a plan with nothing in it is no plan, and a chunk
  // announcing one would put a box on screen with nothing to read.
  const chunks = await runLoop([planCallFrames('call_1', []), proseFrames(`Nothing to plan.\n${CLOSING}`)])
  assert.ok(!chunks.some((c) => c.type === 'plan'), 'an empty declaration yields no plan chunk')
  assert.equal(record(chunks).turns[0].plan, undefined, 'an empty plan is stored as no plan at all')

  // A turn that never declared one carries no key, which is what keeps pre-plan snapshots valid.
  const plain = record([{ type: 'text_delta', text: 'hello' }])
  assert.equal('plan' in (plain.turns[0] as object), false, 'an ordinary turn carries no plan key')
}

async function planIsBounded() {
  const many = Array.from({ length: MAX_PLAN_STEPS + 1 }, (_, i) => ({
    id: `s${i}`,
    text: `Step ${i}`,
    status: 'pending',
  }))

  const outcome = await executeTool('set_plan', JSON.stringify({ steps: many }), null, new AbortController().signal)

  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'INVALID_TOOL_ARGS', 'a plan beyond the cap is refused by the schema, not truncated')
}

/**
 * A declaration that would carry the merged plan past the cap is refused whole, with a code.
 *
 * The declaration schema caps what one call may carry, but the stored plan is the other half of the
 * sum: declarations of twenty and six steps are each legal on their own and merge to twenty-six. The
 * refusal keeps the stored plan exactly as it was, tells the model the cap and the count it would
 * have reached, and leaves the next send — built the way the pane builds it, from the plan the
 * transcript stores — a payload the input schema accepts.
 */
async function declarationsPastTheCapAreRefused() {
  const first: PlanStep[] = Array.from({ length: 20 }, (_, i) => ({
    id: `s${i}`,
    text: `Step ${i}`,
    status: 'pending' as const,
  }))
  const turn1 = await runLoop([planCallFrames('call_1', first), proseFrames('Planned.')])
  const announced = turn1.find((c) => c.type === 'plan')?.plan as PlanStep[] | undefined
  assert.equal(announced?.length, 20, 'a declaration inside the cap lands')

  // What the transcript stores after that turn, read back the way the next send reads it.
  const carried = currentPlan(rehydrateTranscript(record(turn1)).turns)
  assert.equal(carried?.length, 20, 'the stored plan is the twenty steps the declaration landed')

  // The next turn picks the plan up as the renderer hands it over, and declares six more: the merge
  // would reach twenty-six, two past the cap.
  const extra: PlanStep[] = Array.from({ length: 6 }, (_, i) => ({
    id: `n${i}`,
    text: `New ${i}`,
    status: 'pending' as const,
  }))
  const log: unknown[] = []
  const turn2 = await collect(
    runAgentLoop({
      providerId: 'deepseek',
      apiKey: 'test-key',
      model: 'test-model',
      workspaceRoot: null,
      messages: [{ role: 'user', content: 'continue' }],
      plan: carried ?? [],
      autoApprove: false,
      signal: new AbortController().signal,
      fetchImpl: scriptedFetch([planCallFrames('call_2', extra), proseFrames('Done.')], log) as never,
    })
  )

  const result = turn2.find((c) => c.type === 'tool_result')
  assert.equal(result?.ok, false, 'the declaration that would pass the cap is refused')
  assert.equal(result?.code, 'PLAN_TOO_LARGE', 'with its own code, never a sentence to match')
  const said = String(result?.output)
  assert.ok(said.includes(String(MAX_PLAN_STEPS)), `the refusal names the cap: ${said}`)
  assert.ok(said.includes('26'), `and the merged count the declaration would have reached: ${said}`)
  assert.ok(/re-declare/i.test(said), `and tells the model to re-declare within the cap: ${said}`)
  assert.equal(turn2.filter((c) => c.type === 'plan').length, 0, 'no plan chunk announces a refused merge')

  // The stored plan is unchanged: the turn that ends still counts the twenty steps it was handed.
  const notice = turn2.find((c) => c.type === 'turn_end_notice')
  assert.equal(notice?.unfinishedSteps, 20, 'the plan in hand is the one it was handed, untouched by the refusal')

  // And the model was told, not only the card: the tool message of the next request is the refusal.
  const bodies = log as Array<{ messages?: Array<{ role: string; content: string }> }>
  assert.ok(bodies.length >= 2, 'the loop asked the model again after the refusal')
  const toolMessage = bodies[1].messages?.find((m) => m.role === 'tool')
  assert.equal(toolMessage?.content, said, 'the refusal is the tool output the model reads')

  // The next send carries the unchanged plan and is a payload the registered input schema accepts.
  const issues = await chatWithToolsIssues({
    providerId: 'deepseek',
    model: 'test-model',
    messages: [{ role: 'user', content: 'keep going' }],
    workspaceRoot: null,
    autoApprove: false,
    plan: carried ?? undefined,
  })
  assert.equal(issues, undefined, `the next send's payload validates: ${JSON.stringify(issues)}`)
}

/**
 * A conversation saved before the merged cap existed carries a 38-step plan, and still resumes.
 *
 * This is the bricked session's own shape: the stored transcript holds a plan from a build that
 * merged without a cap, `currentPlan` hands it to the send verbatim, and a length check on the
 * handover field refused the whole send as INVALID_INPUT before any provider work. The length
 * invariant lives at write time, so the schema checks the shape only and this payload passes.
 */
async function legacyOverCapPlanStillSends() {
  const legacy: PlanStep[] = Array.from({ length: 38 }, (_, i) => ({
    id: `legacy-${i}`,
    text: `Legacy step ${i}`,
    status: 'pending' as const,
  }))
  const snapshot: TranscriptSnapshot = {
    version: TRANSCRIPT_VERSION,
    interrupted: false,
    turns: [
      { id: 'user-1', role: 'user', content: 'carry on with the refactor', steps: [] },
      { id: 'assistant-2', role: 'assistant', content: 'Working through it.', steps: [], plan: legacy },
    ],
  }
  const carried = currentPlan(rehydrateTranscript(snapshot).turns)
  assert.equal(carried?.length, 38, 'the stored 38-step plan reads back as the checklist the checkpoint shows')

  const issues = await chatWithToolsIssues({
    providerId: 'deepseek',
    model: 'test-model',
    messages: [{ role: 'user', content: 'continue' }],
    workspaceRoot: null,
    autoApprove: false,
    plan: carried ?? undefined,
  })
  assert.equal(
    issues,
    undefined,
    `the next send carrying the stored plan passes the input schema: ${JSON.stringify(issues)}`
  )

  // And the send proceeds: the loop opens with the stored plan, reaches the provider, and counts it.
  const log: unknown[] = []
  const chunks = await runLoop([proseFrames('Continuing.')], {
    plan: carried ?? [],
    messages: [{ role: 'user', content: 'continue' }],
    log,
  })
  assert.ok(log.length >= 1, 'the provider was asked')
  assert.ok(
    chunks.some((c) => c.type === 'text_delta'),
    'the reply streamed back rather than the send stopping at the boundary'
  )
  const notice = chunks.find((c) => c.type === 'turn_end_notice')
  assert.equal(notice?.unfinishedSteps, 38, 'the run carries the stored plan whole, all 38 steps counted')
}

/**
 * The same bricked session, paused at an approval decision, still answers its card and goes on.
 *
 * The send above closes the seam a fresh turn crosses; this is the other one the same stored plan
 * meets. A gated call pauses the run with the plan in hand, the pane hands that plan straight back
 * when the card is approved, and a length check on the resume's plan field refused the decision as
 * INVALID_INPUT — so the conversation could be sent again and still never move past the card it was
 * sitting on. The length invariant lives at write time, so this field is shape only as well.
 */
async function legacyOverCapPlanStillResumes() {
  const legacy: PlanStep[] = Array.from({ length: 38 }, (_, i) => ({
    id: `legacy-${i}`,
    text: `Legacy step ${i}`,
    status: 'pending' as const,
  }))

  // The pause: a gated write with the gate armed, carrying the stored 38-step plan the turn was handed.
  const paused = await runLoop([writeCallFrames('w1', 'src/parser.ts')], {
    plan: legacy,
    messages: [{ role: 'user', content: 'continue' }],
  })
  const pause = paused.find((c) => c.type === 'awaiting_approval')
  assert.ok(pause, 'the gated write pauses the turn for a decision')
  assert.equal((pause?.plan as PlanStep[] | undefined)?.length, 38, 'the pause carries the stored plan whole')

  // The payload the pane sends when that card is approved (chat-panel.tsx:2352): the pause's own
  // messages, calls, steps, continuations and plan handed straight back with the decision. The provider
  // descriptor and the combo id are the pane's undefined ones on a plain conversation, so they are absent.
  const resumePayload = {
    providerId: 'deepseek',
    model: 'test-model',
    messages: pause?.messages,
    workspaceRoot: null,
    autoApprove: false,
    calls: pause?.calls,
    steps: pause?.steps,
    plan: pause?.plan,
    continuations: pause?.continuations,
    decision: 'approved' as const,
  }
  const issues = await resumeIssues(resumePayload)
  assert.equal(
    issues,
    undefined,
    `the resume carrying the stored plan passes the input schema: ${JSON.stringify(issues)}`
  )

  // And the resumed turn proceeds. The handler's own translation of this payload into a loop run sits
  // at agent.ts:2436-2459; driven through `runAgentLoop` here because the handler resolves a real key
  // and a real fetch, and what is being pinned is the boundary plus the run it hands the plan to.
  const log: unknown[] = []
  const resumed = await collect(
    runAgentLoop({
      providerId: 'deepseek',
      apiKey: 'test-key',
      model: 'test-model',
      workspaceRoot: null,
      messages: (pause?.messages ?? []) as never,
      autoApprove: false,
      signal: new AbortController().signal,
      steps: pause?.steps as number,
      continuations: pause?.continuations as number,
      plan: pause?.plan as PlanStep[],
      pending: { calls: pause?.calls as never, denied: false },
      fetchImpl: scriptedFetch([proseFrames('Continuing.')], log) as never,
    })
  )
  assert.ok(log.length >= 1, 'the provider was asked after the decision')
  assert.ok(
    resumed.some((c) => c.type === 'text_delta'),
    'the reply streamed back rather than the decision stopping at the boundary'
  )
  const notice = resumed.find((c) => c.type === 'turn_end_notice')
  assert.equal(notice?.unfinishedSteps, 38, 'the turn that ends is the paused one, still counting the 38 stored steps')
}

/**
 * The stored plan the bricked session carries: 38 steps, saved before the merged cap existed.
 *
 * Built fresh per case so one case's merge cannot leak into the next one's store.
 */
function legacyStoredPlan(): PlanStep[] {
  return Array.from({ length: 38 }, (_, i) => ({
    id: `legacy-${i}`,
    text: `Legacy step ${i}`,
    status: 'pending' as const,
  }))
}

/**
 * R1: a non-growth declaration over a stored over-cap plan lands — existing ids only, no new ones.
 *
 * The merged count is the stored 38, which is not more than `max(MAX_PLAN_STEPS, 38)`: the update
 * rewrites statuses of steps that are already there and adds nothing. Before the escape hatch this
 * was refused PLAN_TOO_LARGE over the 24 cap, freezing every legacy checklist at its stored state.
 */
async function legacyOverCapPlanAcceptsNonGrowthUpdates() {
  const legacy = legacyStoredPlan()
  const declared: PlanStep[] = legacy.slice(0, MAX_PLAN_STEPS).map((step) => ({ ...step, status: 'done' as const }))

  const chunks = await runLoop([planCallFrames('call_1', declared), proseFrames('Progress noted.')], {
    plan: legacy,
    messages: [{ role: 'user', content: 'continue' }],
  })

  const result = chunks.find((c) => c.type === 'tool_result')
  assert.equal(result?.ok, true, `a non-growth update on a stored over-cap plan must land: ${String(result?.output)}`)
  assert.notEqual(result?.code, 'PLAN_TOO_LARGE', 'a status-only update is not a growth refusal')

  const plans = chunks.filter((c) => c.type === 'plan').map((c) => c.plan as PlanStep[])
  assert.equal(plans.length, 1, 'the merged plan is announced')
  assert.equal(plans[0].length, 38, 'the stored 38 steps are kept whole, nothing truncated')
  assert.deepEqual(
    plans[0].map((s) => s.id),
    legacy.map((s) => s.id),
    'in the stored order'
  )
  assert.deepEqual(
    plans[0].slice(0, MAX_PLAN_STEPS).map((s) => s.status),
    Array.from({ length: MAX_PLAN_STEPS }, () => 'done'),
    'the declared existing ids are updated to done'
  )
  assert.deepEqual(
    plans[0].slice(MAX_PLAN_STEPS).map((s) => s.status),
    Array.from({ length: 38 - MAX_PLAN_STEPS }, () => 'pending'),
    'the steps the declaration did not mention are untouched'
  )

  const stored = record(chunks).turns[0].plan
  assert.equal(stored?.length, 38, 'the turn stores the merged 38-step plan')
  assert.equal(stored?.filter((s) => s.status === 'done').length, MAX_PLAN_STEPS, 'with the updated statuses')

  const notice = chunks.find((c) => c.type === 'turn_end_notice')
  assert.equal(notice?.unfinishedSteps, 38 - MAX_PLAN_STEPS, 'and the ending counts only the steps still open')
}

/**
 * R2 (guard): adding a new id to the stored 38 is growth past `max(24, 38)` and is still refused.
 *
 * The escape hatch is for non-growth declarations only: the merged count would be 39, which is past
 * the stored count, so the refusal stands and the store is untouched.
 */
async function legacyOverCapPlanStillRefusesGrowth() {
  const legacy = legacyStoredPlan()
  const growth: PlanStep[] = [{ id: 'legacy-new', text: 'A brand new step', status: 'pending' }]

  const chunks = await runLoop([planCallFrames('call_1', growth), proseFrames('Trying.')], {
    plan: legacy,
    messages: [{ role: 'user', content: 'continue' }],
  })

  const result = chunks.find((c) => c.type === 'tool_result')
  assert.equal(result?.ok, false, 'adding a new id over a stored 38-step plan is growth and is refused')
  assert.equal(result?.code, 'PLAN_TOO_LARGE', 'with the growth code')
  assert.ok(
    String(result?.output).includes('39'),
    `the refusal names the count it would have reached: ${String(result?.output)}`
  )
  assert.equal(chunks.filter((c) => c.type === 'plan').length, 0, 'no plan chunk announces a refused merge')

  const notice = chunks.find((c) => c.type === 'turn_end_notice')
  assert.equal(notice?.unfinishedSteps, 38, 'the stored plan is unchanged, all 38 steps still open')
}

/**
 * D2: when the store is over cap, the growth refusal names both escapes — the non-growth update
 * path, and replace bounded at 24.
 */
async function overCapGrowthRefusalNamesBothEscapes() {
  const legacy = legacyStoredPlan()
  const growth: PlanStep[] = [{ id: 'legacy-new', text: 'A brand new step', status: 'pending' }]

  const chunks = await runLoop([planCallFrames('call_1', growth), proseFrames('Trying.')], {
    plan: legacy,
    messages: [{ role: 'user', content: 'continue' }],
  })

  const said = String(chunks.find((c) => c.type === 'tool_result')?.output)
  assert.ok(said.includes(String(MAX_PLAN_STEPS)), `the refusal names the cap: ${said}`)
  assert.ok(/existing/i.test(said) && /without adding/i.test(said), `it names the non-growth update path: ${said}`)
  assert.ok(/replace/i.test(said), `and the replace escape: ${said}`)
  assert.ok(said.includes('24') || said.includes(String(MAX_PLAN_STEPS)), `replace is bounded at the cap: ${said}`)
}

/**
 * R3: `replace: true` with 24 steps makes the declared 24 the whole stored plan, even on a legacy 38.
 *
 * The declared ids are all new, so under a merge they would have grown the plan to 62 and been
 * refused; replace refuses to merge at all and refuses only a declaration above 24.
 */
async function replaceReplacesALegacyOverCapPlan() {
  const legacy = legacyStoredPlan()
  const fresh: PlanStep[] = Array.from({ length: MAX_PLAN_STEPS }, (_, i) => ({
    id: `fresh-${i}`,
    text: `Fresh step ${i}`,
    status: 'pending' as const,
  }))

  const chunks = await runLoop([planCallFrames('call_1', fresh, true), proseFrames('Plan replaced.')], {
    plan: legacy,
    messages: [{ role: 'user', content: 'continue' }],
  })

  const result = chunks.find((c) => c.type === 'tool_result')
  assert.equal(result?.ok, true, `a replace of 24 steps must land on the legacy plan: ${String(result?.output)}`)

  const plans = chunks.filter((c) => c.type === 'plan').map((c) => c.plan as PlanStep[])
  assert.equal(plans.length, 1, 'the replaced plan is announced')
  assert.deepEqual(plans[0], fresh, 'the stored plan becomes exactly the declared 24 steps')
  assert.deepEqual(record(chunks).turns[0].plan, fresh, 'and the turn records exactly those 24')

  const notice = chunks.find((c) => c.type === 'turn_end_notice')
  assert.equal(notice?.unfinishedSteps, MAX_PLAN_STEPS, 'the ending counts the 24 replaced steps, not the old 38')
}

/**
 * R4 (guard): a replace declaring 25 steps is refused, and a declaration with no `replace` arg still
 * merges exactly as it did.
 */
async function replaceBeyondTheCapIsRefusedAndDefaultStillMerges() {
  const legacy = legacyStoredPlan()
  const tooMany: PlanStep[] = Array.from({ length: MAX_PLAN_STEPS + 1 }, (_, i) => ({
    id: `over-${i}`,
    text: `Over ${i}`,
    status: 'pending' as const,
  }))

  const refused = await runLoop([planCallFrames('call_1', tooMany, true), proseFrames('Nope.')], {
    plan: legacy,
    messages: [{ role: 'user', content: 'continue' }],
  })
  const refusal = refused.find((c) => c.type === 'tool_result')
  assert.equal(refusal?.ok, false, 'a replace declaring 25 steps is refused')
  assert.equal(refusal?.code, 'INVALID_TOOL_ARGS', 'by the declaration cap, before any merge is considered')
  assert.equal(refused.filter((c) => c.type === 'plan').length, 0, 'and announces no plan')
  assert.equal(
    refused.find((c) => c.type === 'turn_end_notice')?.unfinishedSteps,
    38,
    'the stored plan is unchanged by the refused replace'
  )

  // No `replace` argument: the declaration merges over the stored plan as it always did.
  const stored: PlanStep[] = [
    { id: 'read', text: 'Read the parser', status: 'in_progress' },
    { id: 'tests', text: 'Add tests for it', status: 'pending' },
  ]
  const merged = await runLoop(
    [
      planCallFrames('call_1', [
        { id: 'read', text: 'Read the parser', status: 'done' },
        { id: 'ship', text: 'Summarise the change', status: 'pending' },
      ]),
      proseFrames('Done.'),
    ],
    { plan: stored, messages: [{ role: 'user', content: 'continue' }] }
  )
  const plans = merged.filter((c) => c.type === 'plan').map((c) => c.plan as PlanStep[])
  assert.equal(plans.length, 1, 'a default declaration still announces its merged plan')
  assert.deepEqual(
    plans[0].map((s) => [s.id, s.status]),
    [
      ['read', 'done'],
      ['tests', 'pending'],
      ['ship', 'pending'],
    ],
    `default declarations still merge: ${JSON.stringify(plans[0])}`
  )
}

/**
 * R5: after a non-growth all-done update on the legacy plan, the turn-end predicate sees zero open
 * steps — so the notice and the auto-continue it used to trigger both stay away.
 *
 * The schema still caps one declaration at 24, so marking all 38 existing ids done takes two
 * non-growth declarations. Before the escape hatch both were refused and the turn ended counting 38.
 */
async function allDoneLegacyPlanLeavesNothingOpen() {
  const legacy = legacyStoredPlan()
  const first: PlanStep[] = legacy.slice(0, MAX_PLAN_STEPS).map((step) => ({ ...step, status: 'done' as const }))
  const rest: PlanStep[] = legacy.slice(MAX_PLAN_STEPS).map((step) => ({ ...step, status: 'done' as const }))

  // The closing marker is what makes the planless/closed-plan stop a clean finish rather than the
  // markerless tier's shape (Phase 50, D1/D2): with it, nothing is rescued, noticed or carded.
  const chunks = await runLoop(
    [planCallFrames('call_1', first), planCallFrames('call_2', rest), proseFrames(`All done.\n${CLOSING}`)],
    { plan: legacy, messages: [{ role: 'user', content: 'continue' }] }
  )

  const outcomes = chunks.filter((c) => c.type === 'tool_result')
  assert.equal(outcomes.length, 2, 'both non-growth declarations ran')
  assert.deepEqual(
    outcomes.map((c) => c.ok),
    [true, true],
    `both non-growth updates land: ${JSON.stringify(outcomes.map((c) => c.output))}`
  )

  const plans = chunks.filter((c) => c.type === 'plan').map((c) => c.plan as PlanStep[])
  assert.equal(plans.length, 2, 'each declaration announces the merged plan')
  assert.equal(plans[1].length, 38, 'the stored plan is still the 38 steps')
  assert.deepEqual(
    plans[1].map((s) => s.status),
    Array.from({ length: 38 }, () => 'done'),
    'every stored step is done'
  )
  assert.equal(unfinishedPlanSteps(plans[1]), 0, 'the turn-end predicate sees zero open steps')
  assert.equal(planUnfinishedNotice(plans[1], 'model_stop'), null, 'so there is no plan-unfinished notice')

  assert.equal(
    chunks.some((c) => c.type === 'turn_end_notice'),
    false,
    'a stored plan with every step done ends without a notice'
  )
  assert.equal(chunks.filter((c) => c.type === 'auto_continue').length, 0, 'and is not auto-continued')
  assert.equal(chunks.at(-1)?.reason, 'complete', 'it ends the ordinary way')
}

async function main() {
  const suites: Array<[string, () => Promise<void>]> = [
    ['a declared plan reaches the renderer ungated', declaredPlan],
    ['a second declaration merges over the first', mergedDeclarations],
    ['a completed plan stays in the record and in the export', completedPlanStaysInTheRecord],
    ['an empty plan stays absent', planStaysAbsent],
    ['a plan beyond the cap is refused', planIsBounded],
    ['a declaration that would merge past the cap is refused with PLAN_TOO_LARGE', declarationsPastTheCapAreRefused],
    ['a stored legacy over-cap plan still passes the input schema and sends', legacyOverCapPlanStillSends],
    ['a paused over-cap session still passes the resume schema and goes on', legacyOverCapPlanStillResumes],
    ['R1: a non-growth update on a stored legacy over-cap plan lands', legacyOverCapPlanAcceptsNonGrowthUpdates],
    [
      'R2: adding a new id to the stored legacy plan is still refused, store unchanged',
      legacyOverCapPlanStillRefusesGrowth,
    ],
    [
      'D2: an over-cap growth refusal names the non-growth path and replace at 24',
      overCapGrowthRefusalNamesBothEscapes,
    ],
    ['R3: replace with 24 steps makes the legacy plan exactly those 24', replaceReplacesALegacyOverCapPlan],
    [
      'R4: replace with 25 is refused and a default declaration still merges',
      replaceBeyondTheCapIsRefusedAndDefaultStillMerges,
    ],
    ['R5: an all-done non-growth update leaves zero open steps and no notice', allDoneLegacyPlanLeavesNothingOpen],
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
    console.error(`\n${failed} of ${suites.length} plan suite(s) failed`)
    process.exit(1)
  }
  console.log(`\nall ${suites.length} plan checks passed`)
}

void main()
