/**
 * Referential-identity preserver for reactive list re-queries.
 *
 * Every reactive DB flush re-runs the list query and rebuilds every row object, so a
 * memoized row component (MessageRow, ConversationTile) sees a "new" `msg`/`chat` prop on
 * every flush and its React.memo is defeated — the same identity churn that caused the
 * ImageAttachment re-download storm (see src/ui/attachments/ImageAttachment.tsx).
 *
 * `createRowIdentityCache` returns a reconcile function: feed it the freshly-mapped rows
 * and it returns the PREVIOUS object for any row whose content fingerprint is unchanged,
 * so unchanged rows keep their identity across re-queries. The comparison defaults to a
 * deep structural equality — deliberately over-inclusive (every column, nested attachments/
 * reactions/previews), because a missed mutable field would mean stale UI. It compares in
 * place and stops at the first difference, so it allocates nothing (the previous
 * `JSON.stringify` fingerprint built a string per row on every flush). The cache is rebuilt
 * each pass, so rows that left the window don't leak.
 */
/** Deep equality over the plain JSON-shaped data a DB row mapper produces. */
export function rowsDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!rowsDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  if (aKeys.length !== Object.keys(bRecord).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRecord, key)) return false;
    if (!rowsDeepEqual(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

export function createRowIdentityCache<T>(
  keyOf: (row: T) => string,
  equal: (a: T, b: T) => boolean = rowsDeepEqual,
): (rows: T[]) => T[] {
  let cache = new Map<string, T>();
  let lastRows: T[] | null = null;

  return (rows: T[]): T[] => {
    const prevRows = lastRows;
    const next = new Map<string, T>();
    let allKept = prevRows !== null && prevRows.length === rows.length;
    const out = rows.map((row, i) => {
      const key = keyOf(row);
      const prev = cache.get(key);
      const kept = prev !== undefined && equal(prev, row) ? prev : row;
      next.set(key, kept);
      if (allKept && prevRows?.[i] !== kept) allKept = false;
      return kept;
    });
    cache = next;
    // Nothing changed at all → keep the ARRAY identity too (downstream useMemos stay stable).
    const result = allKept && prevRows !== null ? prevRows : out;
    lastRows = result;
    return result;
  };
}
