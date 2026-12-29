import type { Queryable } from '@caspally/db';
import type { PayModel, RateVersion } from '@caspally/pay-engine';

const iso = (d: Date | string) => new Date(d).toISOString();
const n = (v: string | number | null) => Number(v ?? 0);

/** Every pay-terms version for a project (or several), as the pay engine expects them. */
export async function projectRatesFor(db: Queryable, projectIds: string | string[]): Promise<RateVersion[]> {
  const ids = Array.isArray(projectIds) ? projectIds : [projectIds];
  return (
    await db.query<{ id: string; project_id: string; contractor_id: string | null; pay_model: PayModel['type']; hourly_cents: string | null; per_task_cents: string | null; guaranteed_cents: string | null; effective_from: Date; effective_to: Date | null }>(
      `SELECT * FROM rate_versions WHERE project_id = ANY($1)`,
      [ids],
    )
  ).rows.map((r) => {
    const model: PayModel =
      r.pay_model === 'hourly' ? { type: 'hourly', hourlyCents: n(r.hourly_cents) } : r.pay_model === 'per_task' ? { type: 'per_task', perTaskCents: n(r.per_task_cents) } : { type: 'hybrid', guaranteedCents: n(r.guaranteed_cents), hourlyCents: n(r.hourly_cents) };
    const rate: RateVersion = { id: r.id, projectId: r.project_id, model, effectiveFrom: iso(r.effective_from) };
    if (r.contractor_id) rate.contractorId = r.contractor_id;
    if (r.effective_to) rate.effectiveTo = iso(r.effective_to);
    return rate;
  });
}
