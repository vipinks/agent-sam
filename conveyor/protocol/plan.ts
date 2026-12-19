import { z } from 'zod'

/**
 * The agent's plan: the steps the model declared it would take, and where each has got to.
 *
 * Pure, and shared rather than main-only, for the same reason the transcript shape is: main merges a
 * `set_plan` call into the plan its chunk carries, the renderer merges that chunk into the plan the
 * checklist shows, and the transcript stores the result — three processes' worth of interest in one
 * small rule, which is exactly what drifts when it is written down twice.
 *
 * Nothing here touches the disk, a shell or the network, which is also why the tool built on it is
 * the one tool the loop never gates: a plan is a declaration, and a declaration has no effect to
 * consent to.
 *
 * The rules exist because a declaration can lie in two ways. It can lose a step by simply not
 * mentioning it again, which is what `mergePlan` refuses. And it can claim to be running after the
 * turn that was doing the work has ended, which is what `reconcilePlanOnTurnEnd` refuses.
 */

/**
 * The four states a step can be in.
 *
 * `interrupted` is the one the model never sends: it is what a step still `in_progress` becomes when
 * its turn ends, because "in progress" is a claim about now and the end of the turn is the end of
 * the only thing that could be doing the work.
 */
export const PLAN_STATUSES = ['pending', 'in_progress', 'done', 'interrupted'] as const
export type PlanStepStatus = (typeof PLAN_STATUSES)[number]

/**
 * How many steps a plan may hold.
 *
 * A cap rather than a preference: the list arrives from the model and is rendered as a pinned list
 * above the composer, so an unbounded one would be a list that pushes the composer off the screen.
 * It is enforced at write time, at the seams a plan can be written through: the declaration schema
 * refuses a call carrying more than the cap rather than truncating it, `mergePlan` refuses a
 * declaration whose merged result would grow the stored plan past its bound, and `replacePlan`
 * refuses a replacement declaring more than the cap — so the model is told its declaration did not
 * land instead of silently having steps dropped.
 *
 * The merged bound is `max(MAX_PLAN_STEPS, the stored step count)` rather than the cap alone. A plan
 * already stored past the cap by a build that had no merged cap is left as it is, never rewritten or
 * truncated: it accepts non-growth declarations — status updates and re-text of ids it already
 * holds — and refuses only growth, so the checklist the user is looking at stays editable rather
 * than frozen at whatever that old build last wrote. A plan stored at or under the cap keeps the cap
 * of 24 exactly as before.
 */
export const MAX_PLAN_STEPS = 24

/**
 * The coded refusal a plan declaration reports when it would carry the plan past the cap.
 *
 * Reported by both writes the cap bounds — a merge that would grow the plan past
 * `max(MAX_PLAN_STEPS, the stored count)` and a replace declaring more than `MAX_PLAN_STEPS` — so a
 * code in the tool-error family rather than a sentence: the loop turns the refusal into a failed
 * tool outcome carrying this, and callers branch on the code rather than on the message wording.
 * On refusal the stored plan is left untouched.
 */
export const PLAN_TOO_LARGE = 'PLAN_TOO_LARGE'

/** One step. `id` is the identity the model reuses to update a step rather than declare a second. */
export const planStepSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  status: z.enum(PLAN_STATUSES),
})

export type PlanStep = z.infer<typeof planStepSchema>
/** A plan, in the order the model declared it. */
export type Plan = PlanStep[]

/**
 * Read a plan out of something that crossed a boundary, or `null` when there is none.
 *
 * A step whose shape is wrong is dropped rather than failing the whole read: the chunk is the only
 * description of the plan the renderer gets, and refusing it would take the checklist away from the
 * user over one malformed row. A list with nothing usable in it reads as no plan at all, which is
 * the same state as never having had one — an empty checklist is a box on screen with nothing in it.
 */
export function normalizePlan(value: unknown): Plan | null {
  if (!Array.isArray(value)) return null

  const steps: PlanStep[] = []
  for (const item of value) {
    const parsed = planStepSchema.safeParse(item)
    if (parsed.success) steps.push(parsed.data)
  }

  return steps.length > 0 ? steps : null
}

/**
 * Why a declaration was refused: `growth` for a merge that would carry the plan past
 * `max(MAX_PLAN_STEPS, the stored count)`, `replace` for a replacement declaring more than the cap.
 *
 * Kept apart because the two call for different advice: a growth refusal on an over-cap store can be
 * answered by updating existing ids instead, while a replace refusal only asks for a shorter list.
 */
export type PlanMergeRefusal = 'growth' | 'replace'

/**
 * What writing one declaration over the plan in hand produced: the resulting plan, or the count it
 * would have reached and the reason it was refused when that count is over its bound.
 *
 * A value rather than a throw, so this module stays pure and shared between main and the renderer:
 * the loop is the side that turns a refusal into the coded tool failure and the message the model
 * reads, and the renderer keeps reading plans with `normalizePlan`.
 */
export type PlanMerge = { ok: true; plan: Plan } | { ok: false; count: number; reason: PlanMergeRefusal }

/**
 * A plan with an update applied: matching ids are updated, new ids are appended, the rest stay —
 * unless the merged result would exceed `max(MAX_PLAN_STEPS, the stored step count)`, in which case
 * nothing is merged.
 *
 * Written as one rule because the order and the preservation are both load-bearing. The order is the
 * model's, so a plan reads as a sequence of work rather than as whatever order a lookup produced.
 * And a step the update does not mention is kept exactly as it was, which is what makes a *partial*
 * declaration safe: a model that restates only the step it just finished cannot lose the four it has
 * not mentioned since, and the user's checklist cannot silently shrink under them.
 *
 * The bound is checked on the merged result rather than on the declaration alone, because the stored
 * plan is the other half of the sum: two declarations of twenty steps are each inside the cap on
 * their own and together would be a forty-step list. It is the larger of the cap and the stored
 * count, not the cap alone, so a plan already stored past the cap stays updatable: a declaration
 * that only touches ids the stored plan already holds does not grow it and lands, while one that
 * adds a new id would grow it past that bound and is refused whole. The caller keeps the plan it
 * already had, `count` says what the declaration would have reached so the model can be told the
 * bound and the count together, and `reason` says the refusal was growth. Refused rather than
 * truncated, matching the declaration schema's stance: a silently shortened plan is one the model
 * would go on working from.
 */
export function mergePlan(current: readonly PlanStep[], update: readonly PlanStep[]): PlanMerge {
  const merged = current.map((step) => ({ ...step }))
  const at = new Map(merged.map((step, index) => [step.id, index]))

  for (const step of update) {
    const index = at.get(step.id)
    if (index === undefined) {
      at.set(step.id, merged.length)
      merged.push({ ...step })
    } else {
      merged[index] = { ...step }
    }
  }

  const bound = Math.max(MAX_PLAN_STEPS, current.length)
  if (merged.length > bound) return { ok: false, count: merged.length, reason: 'growth' }
  return { ok: true, plan: merged }
}

/**
 * A plan replaced whole by a declaration: the declared steps become the plan, in their order.
 *
 * The escape hatch for a stored plan that has to change shape rather than be updated — a checklist
 * drafted before the work was understood can be restated as the plan the model now means, including
 * one already stored past the cap by an older build, which a merge could only ever update in place.
 * Bounded at `MAX_PLAN_STEPS` on the declaration alone: this seam writes a fresh plan and never has
 * a stored count to make room for, so the bare cap is the whole bound. Refused whole rather than
 * truncated, matching `mergePlan`, and nothing stored is touched on refusal.
 */
export function replacePlan(update: readonly PlanStep[]): PlanMerge {
  if (update.length > MAX_PLAN_STEPS) return { ok: false, count: update.length, reason: 'replace' }
  return { ok: true, plan: update.map((step) => ({ ...step })) }
}

/**
 * A plan as it must read once its turn is over: nothing can still be running.
 *
 * Only `in_progress` moves. A `done` step is finished either way, and a `pending` step is work the
 * model has not started — the next turn may well start it, and marking it interrupted would say the
 * model abandoned something it never picked up. Idempotent, so it does not matter how many endings
 * a turn passes through.
 */
export function reconcilePlanOnTurnEnd(plan: readonly PlanStep[]): Plan {
  return plan.map((step) =>
    step.status === 'in_progress' ? { id: step.id, text: step.text, status: 'interrupted' as const } : { ...step }
  )
}
