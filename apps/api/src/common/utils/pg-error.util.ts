/** PostgreSQL's unique_violation SQLSTATE. */
const UNIQUE_VIOLATION = '23505';
/** no_data_found, which ForgeFlow's functions raise for a row that does not exist. */
const NO_DATA_FOUND = 'P0002';

/** The SQLSTATE of `error`, which Drizzle may have wrapped (then it is on `cause`). */
function sqlStates(error: unknown): unknown[] {
  return [error, (error as { cause?: unknown } | undefined)?.cause].map(
    (candidate) => (candidate as { code?: unknown } | undefined)?.code,
  );
}

/** Whether `error` is the no_data_found raised by a ForgeFlow function. */
export function isNoDataFound(error: unknown): boolean {
  return sqlStates(error).includes(NO_DATA_FOUND);
}

/**
 * Whether `error` is a unique violation of `constraint` (a unique index or constraint name).
 * Drizzle wraps the driver's error, so the PostgreSQL fields may be on `cause`.
 */
export function isUniqueViolation(error: unknown, constraint: string): boolean {
  const candidates = [error, (error as { cause?: unknown } | undefined)?.cause];
  return candidates.some((candidate) => {
    const pg = candidate as { code?: unknown; constraint?: unknown } | undefined;
    return pg?.code === UNIQUE_VIOLATION && pg.constraint === constraint;
  });
}
