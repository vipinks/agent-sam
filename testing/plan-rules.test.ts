import { describe, expect, it } from 'vitest'
import {
  MAX_PLAN_STEPS,
  mergePlan,
  normalizePlan,
  reconcilePlanOnTurnEnd,
  replacePlan,
  type PlanStep,
} from '@/conveyor/protocol/plan'

/**
 * The plan's rules, as rules rather than as wiring.
 *
 * A plan is the model's own declaration of what it is doing, and both rules here exist because a
 * declaration can lie in two ways: by losing a step it simply stopped mentioning, and by still
 * claiming to be running after the turn that was doing the work has ended. Neither is visible in a
 * DOM test, and both are visible here in one assertion each.
 */

function step(id: string, status: PlanStep['status'], text = id): PlanStep {
  return { id, text, status }
}

/** The merged plan, failing the test rather than returning a refusal the caller forgot to read. */
function merged(current: readonly PlanStep[], update: readonly PlanStep[]): PlanStep[] {
  const result = mergePlan(current, update)
  if (!result.ok) throw new Error(`merge refused at ${result.count} steps`)
  return result.plan
}

describe('mergePlan', () => {
  it('matches by id, updating a step in place rather than appending a second one', () => {
    const plan = merged([step('read', 'in_progress')], [step('read', 'done', 'Read the parser')])

    expect(plan).toEqual([{ id: 'read', text: 'Read the parser', status: 'done' }])
  })

  it('appends an id it has not seen, in the order the update gave it', () => {
    const plan = merged([step('read', 'done')], [step('tests', 'pending'), step('run', 'pending')])

    expect(plan.map((s) => s.id)).toEqual(['read', 'tests', 'run'])
    expect(plan.map((s) => s.status)).toEqual(['done', 'pending', 'pending'])
  })

  it('preserves a step the update never mentions, so an update cannot drop work', () => {
    const plan = merged([step('read', 'done'), step('tests', 'in_progress')], [step('tests', 'done')])

    expect(plan.map((s) => [s.id, s.status])).toEqual([
      ['read', 'done'],
      ['tests', 'done'],
    ])
  })

  it('leaves a plan untouched when the update is empty, and stays empty when both are', () => {
    expect(merged([step('read', 'done')], [])).toEqual([step('read', 'done')])
    expect(merged([], [])).toEqual([])
  })

  it('does not mutate either side', () => {
    const current = [step('read', 'pending')]
    const update = [step('read', 'done')]

    merged(current, update)

    expect(current).toEqual([step('read', 'pending')])
    expect(update).toEqual([step('read', 'done')])
  })

  it('accepts a merge that lands exactly on the cap', () => {
    const current = Array.from({ length: MAX_PLAN_STEPS - 1 }, (_, i) => step(`s${i}`, 'pending'))
    const result = mergePlan(current, [step('last', 'pending')])

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.plan).toHaveLength(MAX_PLAN_STEPS)
  })

  it('refuses a merge that would pass the cap whole, reporting the count it would have reached', () => {
    const current = Array.from({ length: MAX_PLAN_STEPS }, (_, i) => step(`s${i}`, 'pending'))
    const result = mergePlan(current, [step('one-too-many', 'pending'), step('and-another', 'pending')])

    expect(result).toEqual({ ok: false, count: MAX_PLAN_STEPS + 2, reason: 'growth' })
  })

  it('accepts a non-growth update on a stored plan already past the cap', () => {
    const stored = Array.from({ length: 38 }, (_, i) => step(`legacy-${i}`, 'pending'))
    const updates = stored.slice(0, MAX_PLAN_STEPS).map((s) => step(s.id, 'done'))

    const result = mergePlan(stored, updates)

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.plan).toHaveLength(38)
      expect(result.plan.map((s) => s.id)).toEqual(stored.map((s) => s.id))
      expect(result.plan.slice(0, MAX_PLAN_STEPS).map((s) => s.status)).toEqual(updates.map(() => 'done'))
      expect(result.plan.slice(MAX_PLAN_STEPS).map((s) => s.status)).toEqual(Array(38 - MAX_PLAN_STEPS).fill('pending'))
    }
  })

  it('refuses growth past an over-cap stored plan, naming the growth refusal', () => {
    const stored = Array.from({ length: 38 }, (_, i) => step(`legacy-${i}`, 'pending'))

    const result = mergePlan(stored, [step('brand-new', 'pending')])

    expect(result).toEqual({ ok: false, count: 39, reason: 'growth' })
  })
})

describe('replacePlan', () => {
  it('makes the declared steps the whole plan, in their order, with nothing from a stored plan kept', () => {
    const declared = [step('a', 'done'), step('b', 'pending')]

    const result = replacePlan(declared)

    expect(result).toEqual({ ok: true, plan: declared })
  })

  it('accepts a replace that lands exactly on the cap', () => {
    const declared = Array.from({ length: MAX_PLAN_STEPS }, (_, i) => step(`s${i}`, 'pending'))

    const result = replacePlan(declared)

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.plan).toHaveLength(MAX_PLAN_STEPS)
  })

  it('refuses a replace declaring more than the cap, naming the replace refusal', () => {
    const declared = Array.from({ length: MAX_PLAN_STEPS + 1 }, (_, i) => step(`s${i}`, 'pending'))

    expect(replacePlan(declared)).toEqual({ ok: false, count: MAX_PLAN_STEPS + 1, reason: 'replace' })
  })

  it('does not alias the declared steps', () => {
    const declared = [step('a', 'pending')]

    const result = replacePlan(declared)

    expect(result.ok).toBe(true)
    if (result.ok) {
      result.plan[0].status = 'done'
      expect(declared).toEqual([step('a', 'pending')])
    }
  })
})

describe('reconcilePlanOnTurnEnd', () => {
  it('marks every in-progress step interrupted, because nothing can still be running', () => {
    const reconciled = reconcilePlanOnTurnEnd([step('read', 'done'), step('tests', 'in_progress')])

    expect(reconciled.map((s) => s.status)).toEqual(['done', 'interrupted'])
  })

  it('leaves pending and done alone: pending is work the next turn may still start', () => {
    const plan = [step('a', 'pending'), step('b', 'done'), step('c', 'interrupted')]

    expect(reconcilePlanOnTurnEnd(plan)).toEqual(plan)
  })

  it('is idempotent, so reconciling twice cannot change the record', () => {
    const once = reconcilePlanOnTurnEnd([step('a', 'in_progress'), step('b', 'pending')])

    expect(reconcilePlanOnTurnEnd(once)).toEqual(once)
  })

  it('leaves an empty plan absent rather than inventing one', () => {
    expect(reconcilePlanOnTurnEnd([])).toEqual([])
  })
})

describe('normalizePlan', () => {
  it('reads a plan out of what crossed the boundary, keeping the order', () => {
    const plan = normalizePlan([
      { id: 'a', text: 'One', status: 'pending' },
      { id: 'b', text: 'Two', status: 'in_progress' },
    ])

    expect(plan).toEqual([step('a', 'pending', 'One'), step('b', 'in_progress', 'Two')])
  })

  it('reads anything that is not a list as no plan at all', () => {
    for (const value of [null, undefined, 'a plan', 42, { steps: [] }]) {
      expect(normalizePlan(value)).toBeNull()
    }
  })

  it('drops a malformed row and keeps the rest, rather than losing the whole plan to one step', () => {
    const plan = normalizePlan([
      { id: 'a', text: 'One', status: 'pending' },
      { id: '', text: 'no identity', status: 'pending' },
      { id: 'c', text: 'Three', status: 'sideways' },
      { id: 'd', text: 'Four', status: 'done' },
    ])

    expect(plan?.map((s) => s.id)).toEqual(['a', 'd'])
  })

  it('reads an empty list as an absent plan, not as an empty checklist', () => {
    expect(normalizePlan([])).toBeNull()
  })
})
