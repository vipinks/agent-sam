import { TriangleAlert } from 'lucide-react'
import { engineFailureContinueCopy, type TurnEndNotice as TurnEndNoticeData } from './agent-session'
import type { TurnEndCause } from '@/conveyor/protocol/turn-end'
import { Button } from '../ui/button'
import { SurfaceProvider } from '../ui/surface'

/**
 * A turn that stopped before it was done, said out loud above the composer.
 *
 * Pinned above the composer rather than written into the transcript for the same reason the plan is:
 * it is about now. A turn that died needs an answer, and the place an answer is given is the composer
 * — which is also what makes the Continue button obviously the next thing to do rather than a control
 * buried in a bubble the user has scrolled past.
 *
 * The wording is branched on the cause and lives here rather than crossing IPC, which is the rule the
 * rest of the app's failures follow: main reports a cause, the UI says what happened in the user's
 * terms. One sentence per ending that has one, because the user needs to know the reply is incomplete
 * and, from the reason, whether asking again is likely to help.
 *
 * `model_stop` on its own words nothing and renders nothing. That is the point of the card's
 * existence: the ordinary ending must not look like an incident, and a card under every answer would
 * make the one that matters indistinguishable from the noise. It is also the ending a turn no longer
 * stops at: a model that quits with steps still on its plan is nudged along by the loop, up to a
 * budget, and the card appears once that budget is spent — which is why the plan's line below is now
 * the exception rather than the routine.
 *
 * A planless `model_stop` can still be a mid-work ending. When the pure rule sees enough tool steps,
 * no `set_plan` and no plan work left, the notice carries `midWork` and this card speaks for it. The
 * flag is what keeps the map's ordinary silence intact: three tool steps that end in a completed
 * answer are work, and a short answer is not an incident.
 *
 * The markerless handback is the other ending the ordinary `model_stop` now carries. The loop rescues
 * a plain stop with no open plan and no closing marker once; the stop past that is announced with
 * `markerless`, which this card words as stopping without a closing signal after its automatic
 * continuations. It is emitted by main regardless of the reply's closing text, and a recorded ending
 * wins in the reducer, so it never stacks on the mid-work card above.
 *
 * `empty_stop` is the one ending that breaks the pattern above without contradicting it. It is an
 * ordinary stop, so it wards nothing about a failure; but the answer it should have carried never
 * arrived, and nothing else in the turn says so — not the last tool result, which looks like every
 * other tool result, and not the plan, which may not exist at all. That absence is the one thing a
 * user cannot see for themselves, which is exactly what earns a card.
 *
 * A notice can say more than one thing, which is why the lines are a list rather than a single
 * sentence: a turn whose reply was cut off *and* whose plan is unfinished is one card that reports
 * both, because a user reading one of them still needs the other.
 *
 * The plan's line is the one this card exists for, and it is what remains of a decision the app has
 * partly taken back. A model that stops on its own with work left on its plan has the ordinary ending
 * and an unfinished task; the loop nudges it while its budget lasts, and when the budget is spent the
 * only thing that can stop that turn from ending in silence is this sentence — which is also what makes
 * the Continue button worth offering once the app has stopped clicking it for the user.
 */

/**
 * What each ending says. `null` for the ending that says nothing.
 *
 * `empty_stop` is the one addition since the card was built, and it is the reason the map is worth
 * reading as a list of endings rather than as a list of failures: this line is not about something that
 * went wrong. The model stopped, which is ordinary, and the sentence exists because the answer that
 * should have followed it did not arrive — the one thing a user cannot see for themselves.
 */
const WORDING: Record<TurnEndCause, string | null> = {
  model_stop: null,
  empty_stop: 'Ended early: the model stopped without saying anything',
  truncated: 'Ended early: the reply was cut off (output limit)',
  stream_error: 'Ended early: the reply was cut off (the connection dropped)',
  // The one ending nobody needs told it was theirs: the run was stopped, and the person who stopped it
  // knows. It says so anyway because the same cause covers the ending nobody watched — a window closed
  // mid-answer — and that user comes back to a card that would otherwise be about a plan with no reason
  // above it.
  interrupted: 'Ended early: the run was stopped before it finished',
  // The combo's own ending. The names and reasons below are the detail; this line is the fact, so the
  // card exists even if the report somehow arrived without attempts.
  combo_failed: 'Ended: no member of this combo could answer',
}

/** The skip reasons, in the user's terms. Branched on the code, never on a sentence main wrote. */
const SKIP_WORDING: Record<string, string> = {
  'no-provider': 'provider is not configured',
  'model-not-enabled': 'model is switched off',
  'no-key': 'no API key saved',
  'window-too-small': 'request does not fit its window',
  'no-vision': 'provider cannot see the attached image',
}

/** A skip or failure reason as one short clause, with the code itself when it came from a failure. */
function attemptReason(attempt: { reason?: string; code?: string }): string {
  if (attempt.reason !== undefined) return SKIP_WORDING[attempt.reason] ?? attempt.reason
  if (attempt.code !== undefined) return attempt.code
  return 'unavailable'
}

/**
 * What a combo walk owes the card.
 *
 * Two shapes, one function, because they are the same report read at two endings. A turn that failed
 * over and then answered gets one quiet line: who served it, and how many were passed over. A turn
 * that exhausted the combo gets the list — each member and the coded reason it could not answer —
 * because that list is the whole of what the user can act on.
 */
function comboLines(notice: TurnEndNoticeData): string[] {
  const combo = notice.combo
  if (combo === undefined) return []

  if (notice.cause === 'combo_failed') {
    return [
      `Combo ${combo.name} — every member was skipped or failed`,
      ...combo.attempts.map((attempt) => `${attempt.providerId} · ${attempt.modelId}: ${attemptReason(attempt)}`),
    ]
  }

  if (combo.attempts.length === 0) return []
  const served = combo.requests[combo.requests.length - 1]
  const passed = combo.attempts.length
  const line =
    served === undefined
      ? `Combo ${combo.name}: ${passed} member${passed === 1 ? '' : 's'} were passed over`
      : `Combo ${combo.name}: ${served.providerId} · ${served.modelId} answered after ${passed} member${
          passed === 1 ? '' : 's'
        } were passed over`
  return [line]
}

/** A planless stop after real tool work, which the plan count cannot describe. */
const MID_WORK = 'Ended mid-work: the model stopped after several steps without a plan'

/** D4: the plain stop that spent the markerless tier without ever sending the closing marker. */
const MARKERLESS = 'Stopped without a closing signal after its automatic continuations'

/** A consent pause the process did not survive, which is not a reply that stopped arriving. */
const LOST_PENDING = 'Ended while waiting for your approval — the app closed before you answered.'

/**
 * The plan that was not finished, which is not the same news as the reply stopping.
 *
 * Counted in steps rather than described, because the checklist above the card is already the
 * description and repeating it here would be the same list twice. What the number adds is that the
 * turn is over — which is the one thing the checklist cannot say for itself.
 */
function unfinishedCopy(steps: number): string {
  return `Ended with the plan unfinished — ${steps} ${steps === 1 ? 'step' : 'steps'} remain`
}

export function TurnEndNotice({
  notice,
  onContinue,
}: {
  notice: TurnEndNoticeData | null
  /** Sends the resume message. Absent on a card read back from a stored transcript. */
  onContinue?: () => void
}) {
  if (!notice) return null

  const lines = [
    // A failure's own copy replaces the generic stream_error sentence: "the connection dropped" is not
    // what a non-zero exit means, and the exit code plus the tail is what the user can act on.
    notice.failure === undefined ? WORDING[notice.cause] : engineFailureContinueCopy(notice.failure),
    notice.midWork === true ? MID_WORK : null,
    notice.markerless === true ? MARKERLESS : null,
    notice.unfinishedSteps === undefined ? null : unfinishedCopy(notice.unfinishedSteps),
    notice.lostPending === true ? LOST_PENDING : null,
    ...comboLines(notice),
  ].filter((line): line is string => line !== null)
  // Nothing to read for this ending — the ordinary one — so nothing on screen. The card exists for the
  // endings that need explaining, and a row under every answer is how it stops being read.
  if (lines.length === 0) return null

  // The button appears only where continuing is both possible and meaningful. A card from a stored
  // transcript has no run behind it and passes no handler, so the reason is shown without an action —
  // history is a record, not a thing to click.
  const actionable = notice.resumable && onContinue !== undefined

  return (
    <section
      aria-label="Turn ended early"
      className="mb-2 flex animate-in items-center gap-2 rounded-md bg-card px-2 py-1.5 shadow-sm fade-in-0 slide-in-from-bottom-1 duration-200 ease-out motion-reduce:animate-none"
    >
      <TriangleAlert aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 flex-col">
        {lines.map((line) => (
          <span key={line} className="text-[11.5px] leading-snug text-muted-foreground">
            {line}
          </span>
        ))}
      </div>
      {actionable ? (
        // The card is a card, and its one control recesses into it rather than taking its plate. Wrapped
        // around the button alone because the section is the surface: the declaration belongs to the thing
        // that paints `bg-card`, and the heading beside it is text rather than a control.
        <SurfaceProvider kind="card">
          <Button size="sm" variant="outline" className="shrink-0" onClick={onContinue}>
            Continue
          </Button>
        </SurfaceProvider>
      ) : null}
    </section>
  )
}
