/**
 * Event-type filtering shared by the DLQ list and batch replay, so "Batch Replay Matching
 * Filter" replays exactly the rows the list showed: a case-insensitive substring match.
 *
 * `%`, `_` and `\` in the user's text are matched literally, not as LIKE wildcards.
 */
export function eventTypeContainsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

/** SQL condition for `column` containing the pattern bound at `$paramIndex`. */
export function eventTypeContainsSql(column: string, paramIndex: number): string {
  return `${column} ILIKE $${paramIndex} ESCAPE '\\'`;
}
