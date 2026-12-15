import type { Query } from '../db.ts'

/** The plan stops the next person or number of a new company; whoever is already there stays. */
export class PlanLimit extends Error { statusCode = 403 }

/** True when the company may add one more. A cap of null means no cap. */
export async function capacity(q: Query, kind: 'people' | 'numbers'): Promise<boolean> {
  const r = (await q(kind === 'people'
    ? 'select max_people m, (select count(*)::int from users where active) n from tenants'
    : 'select max_numbers m, (select count(*)::int from numbers where active) n from tenants'))[0]
  return !r || r.m === null || r.n < r.m
}

export async function requireCapacity(q: Query, kind: 'people' | 'numbers'): Promise<void> {
  if (!(await capacity(q, kind))) {
    const m = (await q(`select max_${kind === 'people' ? 'people' : 'numbers'} m from tenants`))[0].m
    throw new PlanLimit(`Your plan allows ${m} ${kind === 'people' ? (m === 1 ? 'person' : 'people') : (m === 1 ? 'number' : 'numbers')}. Ask the owner to change the plan.`)
  }
}
