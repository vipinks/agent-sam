import type { PlanStep } from './plan'

/**
 * How a turn ended, and whether there is anything left to continue.
 *
 * Pure, and shared rather than main-only, for the same reason the plan's rules are: main diagnoses
 * the ending — it is the side holding the provider's stream — and the renderer decides what to say
 * about it, so the vocabulary and the mapping into it have to be one thing rather than two.
 *
 * The rule exists because a turn can die in several ways and every one of them used to look exactly
 * like success. The model can finish (`model_stop`), the provider can cut the reply off at its own
 * output limit (`truncated`), or the reply can stop arriving mid-sentence (`stream_error`). The first
 * is the ordinary ending and needs nothing said about it. The other two are a conversation that
 * stopped without announcing itself, which is what this vocabulary exists to make sayable.
 *
 * A fourth was added once live use showed the ordinary ending's cousin: a model stop whose reply never
 * arrived at all (`empty_stop`). Nothing had gone wrong by any measure the other three read — an
 * ordinary finish reason, no cut payload, a stream that ended cleanly — and yet the answer was absent,
 * so the conversation ended on whatever its last tool result had been, with no card and no cause. It is
 * the ordinary ending with nothing written where the answer belongs, and it is named separately because
 * the two need different things said about them: one is the model's answer, which says nothing, and the
 * other is the absence of an answer, which is the whole of what the user is owed.
 */

/**
 * The endings. Closed set, because every one of them is something the UI must word.
 *
 * `empty_stop` sits beside `model_stop` rather than behind the two cut-short endings: from the model's
 * side those two are one event that differs only in whether it wrote anything.
 *
 * `interrupted` is the one ending the reply did not produce at all. It is the run being stopped from
 * outside — the user's own Stop, or a window closing mid-answer — and it is here rather than left to
 * the unwinding because an abort used to leave the loop by the shortest path, with no ending, no
 * notice and no record: a plan mid-way through a turn vanished from the state while the checklist on
 * screen still showed it. It is last because it is not evidence about the reply: `turnEndCause` never
 * returns it, and only the exits that know the run was cancelled can.
 */
export const TURN_END_CAUSES = [
  'model_stop',
  'empty_stop',
  'truncated',
  'stream_error',
  'interrupted',
  'combo_failed',
] as const
export type TurnEndCause = (typeof TURN_END_CAUSES)[number]

/**
 * The `finish_reason` / `stop_reason` values that mean the provider ran out of output room.
 *
 * `length` is the OpenAI-dialect spelling and `max_tokens` is Anthropic's; they are the same event,
 * so both are listed rather than one being translated into the other at the parser.
 *
 * Anything else — `stop`, `tool_calls`, `end_turn`, `tool_use`, a value a newer provider invented —
 * is read as the model stopping on its own. That is deliberate: an ending nobody can name is not
 * evidence of truncation, and inventing a card for it would put a Continue button under answers that
 * are already complete, which is how a user learns to ignore the button that matters.
 */
export const TRUNCATION_FINISH_REASONS = ['length', 'max_tokens'] as const

/**
 * What the loop observed about one assistant reply.
 *
 * Evidence rather than a verdict: the mapping from these facts to a cause is the rule below, and
 * keeping the two apart is what lets the rule be tested on values a provider was never asked for.
 */
export interface TurnEndEvidence {
  /**
   * Every finish reason the stream reported for this reply, in arrival order.
   *
   * A list rather than one value because the stream is the authority and not every provider sends
   * the frame exactly once: reading only the last would let a truncation be overwritten by a later
   * frame, so a single truncating value anywhere in the reply is enough.
   */
  finishReasons: readonly string[]
  /** True when an accumulated tool-call payload was not valid JSON when the stream ended. */
  toolCallCut: boolean
  /**
   * The reply's text, exactly as the loop assembled it off the stream.
   *
   * Evidence of its own, and the only evidence there is for the ending that has no other: a reply that
   * said nothing is distinguishable from a reply that said something by its own text and by nothing
   * else, and the side holding the stream is the only side that has it to hand.
   */
  finalText: string
  /**
   * How many tool calls the reply asked for, once its fragments were assembled.
   *
   * The other half of that question rather than a detail: a model that asks for a tool and writes no
   * prose has an empty `finalText` on most of its turns, so a rule reading the text alone would end the
   * turn over the very call the model asked for.
   */
  toolCalls: number
  /**
   * The code of a failure raised while the reply was arriving, if one was.
   *
   * Only failures from that phase arrive here. A provider that refused the request outright — no
   * key, a rejected key, a rate limit — never started a reply, so there is no turn to diagnose and
   * those keep the failure path they already had.
   */
  streamErrorCode?: string
}

/**
 * The cause, from the strongest evidence available.
 *
 * The order is the whole rule. A stream that broke explains every other observation — a truncated
 * reply that is also cut mid-JSON is a reply that stopped arriving — so it is read first. A
 * truncating finish reason outranks a cut payload because the provider said so in its own words,
 * while a cut payload is an inference drawn from JSON that does not parse. An empty reply is read last
 * of all, because it is the weakest evidence here: a cap and a dropped line say something about the
 * ending whatever the text says, and a reply that asked for a call has spoken without prose. What is
 * left at the end of that order — a reply that stopped on its own and left nothing behind — is the one
 * ending nothing else can name. And the fallback is the ordinary ending rather than an accusation:
 * nothing observed means nothing went wrong.
 */
export function turnEndCause(evidence: TurnEndEvidence): TurnEndCause {
  if (evidence.streamErrorCode !== undefined) return 'stream_error'
  if (evidence.finishReasons.some((reason) => isTruncating(reason))) return 'truncated'
  if (evidence.toolCallCut) return 'truncated'
  if (evidence.toolCalls === 0 && evidence.finalText.trim() === '') return 'empty_stop'
  return 'model_stop'
}

function isTruncating(reason: string): boolean {
  return (TRUNCATION_FINISH_REASONS as readonly string[]).includes(reason)
}

/**
 * Whether a stream's accumulated tool-call payloads ended mid-JSON.
 *
 * A tool call arrives as fragments, so the only way to know whether the last of them arrived is to
 * try to read the result: JSON that does not parse is a payload that was still being written when
 * the stream stopped. A payload that never arrived at all is not counted — a provider that sent an
 * id and a name and no arguments has said something the tool layer can refuse in its own terms, and
 * calling that a cut reply would put a truncation card under a call that was merely malformed.
 */
export function isToolCallCut(payloads: readonly string[]): boolean {
  return payloads.some((payload) => {
    const json = payload.trim()
    if (json === '') return false
    try {
      JSON.parse(json)
      return false
    } catch {
      return true
    }
  })
}

/**
 * Whether this ending is one the reply itself was cut short by.
 *
 * One distinction, asked in one place. The loop empties a cut reply's frame before anything runs —
 * acting on half a request is worse than acting on none of it — and that holds for both of the causes
 * here and for neither of the other two. A reply that stopped on its own owns the calls it asked for,
 * whether or not it wrote a word around them, which is why `empty_stop` is answered with `model_stop`
 * rather than with the two beside it. Read from the cause rather than from the frame, so the one place
 * that decides what an ending is stays the one place that decides what may run.
 */
export function isReplyCutShort(cause: TurnEndCause): boolean {
  return cause === 'truncated' || cause === 'stream_error'
}

/**
 * Whether a turn that ended this way can be picked up again.
 *
 * A turn the model stopped on its own has nothing to continue — it said what it had to say, and
 * asking again would produce a second answer to a finished question. A truncated reply is the same
 * turn stopped by the provider rather than by the model, and the two can always be continued: the
 * conversation is intact on the provider's side of the next request, so continuing costs one
 * round-trip and rewrites nothing. That is also why this is the predicate the notice is emitted on: a
 * dead turn is exactly a turn that can be resumed, and for the two cut-off causes it answers about the
 * reply where the loop answers about the work. The two sets differ on both sides and deliberately: this
 * one allows every reply that was cut short, while `shouldAutoContinue` below also allows a stop with a
 * plan left and still excludes a dropped connection.
 *
 * An empty stop is resumable, and it is the case that makes this rule's subtraction worth stating
 * plainly: the model did stop on its own, but the one thing it did not do is answer, and there is
 * therefore something to continue. What this refuses is not "the model stopped" but "the model
 * finished" — which is why the ordinary ending is the only one it refuses.
 *
 * An interrupted turn is resumable on the same terms, and the subtraction is what says so: the run was
 * cancelled, not answered, and the conversation on the provider's side is exactly as it was a moment
 * before the abort. The click that picks it back up is the user's, and this predicate is the half of
 * the card that decides whether to offer one at all.
 */
export function isResumable(cause: TurnEndCause): boolean {
  return cause !== 'model_stop'
}

/**
 * What a turn owes the user when it ends with work still on its plan.
 *
 * The rule exists because a plan is the one part of a turn that can say "there is more" in the user's
 * own terms, and a turn that stopped partway through one used to be indistinguishable from a turn that
 * had finished: the checklist sat there with steps still pending and nothing on screen said the run was
 * over. A plan that rots quietly is worse than one that failed loudly.
 *
 * `cause` is part of the question rather than a switch over the answer. The verdict does not depend on
 * it — unfinished work is unfinished whether the reply stopped on its own or was cut off, and a rule
 * that only spoke up for the dramatic ending would be silent exactly where it is needed most — so it is
 * echoed into the payload and the caller merges one object rather than pairing a payload with the fact
 * it came from. Said plainly here because it is the sort of parameter a later reader would otherwise
 * add branches to.
 */
export interface PlanUnfinishedNotice {
  /** The ending this notice belongs to, as it was diagnosed. */
  cause: TurnEndCause
  /**
   * How many steps are not done: work still pending, plus work a reconciled plan marked interrupted.
   *
   * Counted from the plan the caller reconciled, never from the plan as it was declared — a step the
   * turn was midway through is unfinished work, and calling it anything else would report a stopped
   * turn as having finished what it started.
   */
  unfinishedSteps: number
  /**
   * Always true, and the reason this notice is said apart from the cause copy.
   *
   * An unfinished plan is work that can be picked up whatever the reply did, so the model stopping on
   * its own is not the end of the matter. `isResumable` answers about the *reply* — a complete answer
   * has nothing to continue — and this answers about the *work*, which is a different question with a
   * different answer. Whether that pick-up is the user's click or the loop's own nudge depends on the
   * cause, which is what `shouldAutoContinue` decides; this flag is the weaker claim both cases share,
   * and is what the card reads when the loop has stopped continuing.
   */
  resumable: true
}

/**
 * How many steps of a plan are still to do: pending work, plus work a reconciliation marked interrupted.
 *
 * Counted from the plan the caller reconciled, never from the plan as it was declared — a step the turn
 * was midway through is unfinished work, and calling it anything else would report a stopped turn as
 * having finished what it started.
 */
export function unfinishedPlanSteps(plan: readonly PlanStep[]): number {
  return plan.filter((step) => step.status !== 'done').length
}

/**
 * The notice a plan-shaped ending has earned, or null when there is nothing to announce.
 *
 * Null for a turn with no plan and for a plan with every step done, which is what keeps the card off
 * the overwhelming majority of turns: a notice under every answer is a notice nobody reads.
 */
export function planUnfinishedNotice(plan: readonly PlanStep[], cause: TurnEndCause): PlanUnfinishedNotice | null {
  const unfinishedSteps = unfinishedPlanSteps(plan)
  if (unfinishedSteps === 0) return null

  return { cause, unfinishedSteps, resumable: true }
}

/**
 * How many tool steps make a planless model stop worth a generic notice.
 *
 * Turn E's planless death had roughly ten tool steps behind it before the model stopped, so three is
 * low enough to catch the observed shape and high enough to spare a one- or two-step answer. The
 * number is deliberately a floor rather than an exact count: the notice says only that the stop
 * happened mid-work, and a card that counted the tools would be a second, less useful report. Three
 * balances the two errors a bound like this can make — a miss is one silent two-step ending, while a
 * false card costs a little attention but no tokens, because this notice never auto-continues.
 */
export const MID_WORK_MIN_STEPS = 3

/** The evidence a planless stop is judged against. */
export interface MidWorkEvidence {
  /** The ending being judged. Only the ordinary model stop can earn this notice. */
  cause: TurnEndCause
  /** How many tool steps this turn ran, whether they succeeded or failed. */
  steps: number
  /** Whether any of those steps was `set_plan`, which means the turn had a plan of its own. */
  sawSetPlan: boolean
  /** The plan in hand after the turn-end reconciliation. */
  plan: readonly PlanStep[]
  /**
   * Whether the model wrote assistant text after its last tool result.
   *
   * The one fact that says the turn ended on an answer rather than on a tool. A planless stop after
   * several steps is mid-work only while the last thing the reply did was act; prose after the last
   * step is the model speaking last, and speaking last is what an answer is, whatever the tool count
   * behind it says. Live-only: only the pane sees the stream in order, so main never supplies it.
   */
  spokeAfterLastTool?: boolean
}

/** What a planless stop after real work says about itself. */
export interface MidWorkNotice {
  cause: 'model_stop'
  midWork: true
  resumable: true
}

/**
 * A generic notice for a planless stop after real work.
 *
 * A plan is the usual witness that a turn stopped mid-task, but it is not the only one: a planless
 * turn can run ten tools, stop on a complete reply, and leave the user with nothing but the last tool
 * card and no statement that the run is over. This rule gives that shape a card without turning every
 * one- or two-step answer into an incident. The fenced evidence is the whole rule: an unfinished plan
 * already has `planUnfinishedNotice`, a `set_plan` step is also a plan-shaped ending, and every cause
 * other than `model_stop` already has its own copy and handling. The closing-text fence is the fourth,
 * and it is evidence the other three cannot see: a reply that wrote after its last tool result has
 * already told the user what it did, so the shape that looks mid-work from the counts is the ordinary
 * ending from the stream — and carding it is the false positive that teaches the user to ignore the
 * card that matters.
 *
 * `shouldAutoContinue` is deliberately not asked here and remains false for this notice: the user gets
 * the Continue button, but the app does not spend a round-trip on a stop it cannot prove was unfinished.
 */
export function midWorkNotice(evidence: MidWorkEvidence): MidWorkNotice | null {
  if (evidence.cause !== 'model_stop') return null
  if (evidence.spokeAfterLastTool === true) return null
  if (evidence.steps < MID_WORK_MIN_STEPS) return null
  if (evidence.sawSetPlan) return null
  if (unfinishedPlanSteps(evidence.plan) !== 0) return null

  return { cause: 'model_stop', midWork: true, resumable: true }
}

/**
 * The line a reply carries to say it finished on purpose.
 *
 * The plan gate can only see work the model declared, so a turn that never declared a plan — or that
 * closed its plan — had no way to say "this is the end" that the loop could read: a plain stop was a
 * death to rescue when a plan was open, and silence when it was not. This sentinel is the one
 * deliberate closing signal the protocol has. It is spelled exactly, matched whole after trimming as
 * the last non-empty line of the assembled final message, and never as a substring: prose that
 * mentions it mid-sentence is prose, not a close.
 */
export const TURN_COMPLETE_MARKER = '[[TURN-COMPLETE]]'

/**
 * Whether the assembled final reply carries the closing marker as its last non-empty line.
 *
 * Pure over the text the loop already holds — main is the side that assembled the stream, and the
 * renderer never parses text: it trims the trailing marker line only when the ending's flag says so.
 * Matching whole after trimming is the whole fence: a marker inside a sentence, a marker followed by
 * more prose, or a marker that is not the last non-empty line is not a closing signal.
 */
export function hasClosingMarker(text: string): boolean {
  const lines = text.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (line === '') continue
    return line === TURN_COMPLETE_MARKER
  }
  return false
}

/**
 * The reply's text with its trailing closing-marker line removed, when it carries one.
 *
 * Called only where the marker is the closing signal the turn is ending on: main strips it from the
 * text the assistant turn is recorded with (so the sentinel never re-enters the history sent back to
 * the provider), and the renderer trims the trailing marker line only when the `closing` flag says
 * the reply closed. A text with no trailing marker comes back byte for byte unchanged.
 */
export function stripClosingMarker(text: string): string {
  if (!hasClosingMarker(text)) return text
  const lines = text.split(/\r?\n/)
  let index = lines.length - 1
  while (index >= 0 && lines[index].trim() === '') index -= 1
  return lines.slice(0, index).join('\n').replace(/\s+$/, '')
}

/**
 * How many times one turn may continue itself before the user is asked.
 *
 * A cap rather than a preference, and the number is the product decision: a turn that has stopped eight
 * times with the same steps still on its plan is not going to be talked into finishing by a ninth
 * nudge, so the stop past it is the one the card goes up for. It is also what keeps this feature
 * bounded in the user's money rather than in the app's hope.
 *
 * Eight rather than four because four was set against a model that stops on its own, and that is not
 * the death a long turn actually has. Four continuations of a capped reply is a quarter of a plan, and
 * a plan that takes ten exchanges to finish — which is what a real piece of work takes — hit the card at
 * the exact moment the loop had learned enough to help.
 */
export const AUTO_CONTINUE_MAX = 8

/**
 * How many times the markerless tier may rescue one turn.
 *
 * One, and deliberately small: a plain stop with no closing marker is rescued once so a shape the
 * plan gate cannot see does not die silently, and a second markerless stop is the evidence a nudge
 * will not change the answer — that stop is the user's, and the handback notice says so. The tier
 * spends the same counter the plan-open tier spends, so total spend never exceeds `AUTO_CONTINUE_MAX`
 * and no new counter, pause-payload field or resume-schema field exists.
 */
export const MARKERLESS_MAX = 1

/**
 * Whether a turn that is ending should be picked up again by the app rather than by the user.
 *
 * This reverses an earlier decision, deliberately, and then corrects its first attempt at that reversal.
 * Phase 23 and Phase 31 both chose no auto-continue, on the grounds that continuing is the user's click;
 * live use then showed what that choice costs. A stop with steps still on the plan stops at the same
 * place every time, so the click was never a decision — it was the same click, over and over, until the
 * user learned to stop reading the card. So the app takes the click it can predict, up to a budget, and
 * the user's Continue becomes the exception: the endings a nudge cannot fix.
 *
 * Phase 33 took that to mean `model_stop` alone, on the reasoning that nudging a cut-off reply buys the
 * same cap again. That reasoning was wrong in practice, and the evidence was the live-use failure this
 * phase exists for: on a long turn the dominant death is not the model deciding it is done, it is the
 * provider running out of output room mid-plan. `truncated` is not a decision the model made — it is
 * the same turn, stopped at the same place by a limit on the reply rather than on the work — so nudging
 * it continues the work, and a request that asks for the rest fits under the cap the next reply has.
 * Automating the click the user would have made anyway is the whole point of the rule, and a truncated
 * turn with work left is exactly that click.
 *
 * `stream_error` stays manual, and it is the one line kept from Phase 33's split: a reply that stopped
 * arriving is not a state a further request can move. Nothing the app sends reopens the connection, and
 * the person is the only party who can act on a dropped line — which is why the card, and not a nudge,
 * is what that ending gets.
 *
 * Written as a predicate over the reconciled plan, like every other rule here: the caller reconciles
 * once, and this decides on the same list the card would have counted.
 *
 * Two tiers, one counter. An unfinished plan is the first witness that the turn stopped mid-task,
 * and it keeps its cap of `AUTO_CONTINUE_MAX` exactly as it had — the closing marker does not
 * override an open plan, so a model cannot buy an early exit by declaring completion with work
 * still outstanding. With no work left the plan gate is blind, and the second tier is the plain
 * stop's alone: a `model_stop` with a closed or absent plan gets no rescue when its reply ended with
 * the closing marker (the last non-empty line, matched whole), and one rescue while the shared
 * counter is below `MARKERLESS_MAX` when it did not. Every other cause keeps the answer it had on a
 * closed plan — only the plain stop participates in the markerless tier — and the tier spends the
 * same counter, so total spend never exceeds the plan-open bound.
 *
 * `empty_stop` needs no line of its own for the plan tier, and that is the point: an unfinished plan
 * is continued exactly as a plain stop's is — same plan, same budget, same answer — which is why
 * the test for it compares the two causes on every plan-open input. With no work left, a silent
 * stop keeps its own `empty_stop` notice and is not part of the markerless tier.
 */
export function shouldAutoContinue(
  cause: TurnEndCause,
  plan: readonly PlanStep[],
  usedBudget: number,
  closing = false
): boolean {
  if (cause === 'stream_error') return false
  // A combo that exhausted every member is not a turn a nudge can help: the next request would walk
  // the same list and fail at the same members for the same reasons. The user is owed the list, and
  // the choice of what to change, rather than one more round-trip paid to reproduce the failure.
  if (cause === 'combo_failed') return false
  // An abort is a decision, and the one that most obviously is: the person pressed Stop, or closed the
  // window, and a loop that answered that by asking the model to carry on would be doing the opposite
  // of what it was told. It is the second cause with a line of its own — not because it is technically
  // unlike a stop, but because the rule's premise is "the ending nobody chose", and this one was chosen.
  if (cause === 'interrupted') return false
  // First tier: work on the plan, rescued up to the same cap of eight, marker or no marker.
  if (unfinishedPlanSteps(plan) > 0) return usedBudget < AUTO_CONTINUE_MAX
  // Second tier: a closed or absent plan, and the plain stop alone. The marker is the closing
  // signal and stops the turn cleanly; a plain stop without it is rescued once while the markerless
  // budget is unspent. Every other cause on a closed plan stops on the terms it already had.
  if (cause !== 'model_stop') return false
  if (closing) return false
  return usedBudget < MARKERLESS_MAX
}

/**
 * What the app says to the model when it continues a turn the model had stopped.
 *
 * A user-role message, because that is the only role the provider's API has for the operator speaking,
 * and it is sent to the provider and never rendered as user speech: the pane is never told a person
 * typed this, so a transcript of the conversation has no such turn in it.
 *
 * It names the count and the place to start, because those are the two things a stopped model gets
 * wrong when it resumes — it restates what it already finished, or it picks up somewhere arbitrary. The
 * number is the reconciled plan's own, so it describes the work that is actually left.
 */
export function autoContinueNudge(unfinishedSteps: number): string {
  return `You stopped with ${unfinishedSteps} plan steps remaining; continue now from the first unfinished step without restating completed work`
}

/** What a plain stop with no closing signal owes the user once the markerless tier is spent. */
export interface MarkerlessNotice {
  cause: TurnEndCause
  markerless: true
  resumable: true
}

/** The evidence a markerless stop is judged against. */
export interface MarkerlessEvidence {
  cause: TurnEndCause
  plan: readonly PlanStep[]
  usedBudget: number
  /** Whether the reply ended with the closing marker as its last non-empty line. */
  closing: boolean
  /** Whether the caller allows a nudge to answer this ending at all. */
  continuable: boolean
}

/**
 * The notice a markerless stop earns once its one rescue has been spent, or null otherwise.
 *
 * The honest handback for the shape the plan gate cannot see: a plain stop with no open plan and no
 * closing marker. The loop rescues that shape once (`MARKERLESS_MAX`), and the stop past it is the
 * one this notice is for — distinct from plan-unfinished and from the renderer's mid-work card, and
 * resumable so the Continue click stays offered. It is deliberately not fenced by `spokeAfterLastTool`:
 * that fence belongs to the renderer's mid-work rule and is exactly what made this death silent. A
 * recorded ending wins there, so the two can never double-card. Only the plain stop takes the
 * markerless tier, so only a plain stop can spend it; the other causes keep their own endings, the
 * three refusals stay refused, and a caller that may not nudge at all (a denial) gets nothing.
 */
export function markerlessNotice(evidence: MarkerlessEvidence): MarkerlessNotice | null {
  if (!evidence.continuable) return null
  if (evidence.cause !== 'model_stop') return null
  if (unfinishedPlanSteps(evidence.plan) !== 0) return null
  if (evidence.closing) return null
  if (evidence.usedBudget < MARKERLESS_MAX) return null

  return { cause: evidence.cause, markerless: true, resumable: true }
}

/**
 * What the app says to the model when it continues a markerless stop.
 *
 * The plan-open nudge names the steps remaining; this one has no plan to count and names the missing
 * closing marker instead, so the model knows what the loop is waiting for. One line, like the other
 * nudge, because it arrives at the provider as a user-role message.
 */
export function markerlessNudge(): string {
  return `You stopped without the closing marker; continue now, and end your final message with the line ${TURN_COMPLETE_MARKER} only when the work is genuinely complete`
}

/**
 * What the Continue button sends, as an ordinary user message.
 *
 * A sentence rather than a protocol marker, because that is what it becomes: the next request is a
 * normal one, and the model reads this where it would read anything else the user typed. One string
 * for both causes, because the reply was cut off either way and the model has what it needs to carry
 * on in the history it already has.
 */
export const RESUME_MESSAGE = 'Continue from where you left off.'
