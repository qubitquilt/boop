/**
 * The one duration formatter.
 *
 * Five modules used to carry their own copy of this, and the copies
 * were not the same: the shared one rounded the milliseconds and
 * clamped a negative to zero, the four in the apps did neither, and
 * all of them could print "0m 60s" for a duration that rounded over
 * a minute. One formatter, one answer, so a run reads the same in
 * the table, the inspector, and the stage timeline.
 */
export function fmtDuration(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped < 1000) return `${Math.round(clamped)}ms`;
  const seconds = Math.round(clamped / 1000);
  if (seconds < 60) return `${(clamped / 1000).toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
