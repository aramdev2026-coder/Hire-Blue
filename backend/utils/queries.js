export const CANDIDATE_DEEP_INCLUDE = {
  education: true,
  technical: true,
  experience: true,
};

/**
 * One GROUP BY query instead of one COUNT per row.
 * Returns a Map of field value -> row count; missing keys mean 0.
 */
export async function countGroupedBy(delegate, field, where = {}) {
  const rows = await delegate.groupBy({ by: [field], _count: { _all: true }, where });
  return new Map(rows.map((r) => [r[field], r._count._all]));
}
