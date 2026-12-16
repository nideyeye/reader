/**
 * Which position a reopening reader lands on (进度协同设计 2026-12-16).
 *
 * Three candidates compete: this device's own last position, the server's current
 * position, and the server's furthest watermark (another device may have read
 * ahead). The highest percentage wins, ties break by recency; a dialog is only
 * worth the interruption when the winner is ahead of *this* device by more than
 * the merge epsilon — a reader resuming an interrupted session should never be
 * asked a question whose answer points backwards.
 */
export interface RestoreCandidate {
  locator: string;
  percentage: number;
  updatedAt: number;
}

export interface RestoreDecision {
  /** Where to open; `null` means no record anywhere — start at page one. */
  target: RestoreCandidate | null;
  /** The target sits on the server and leads the local position by more than `eps`. */
  askUser: boolean;
  /** The target is ahead of the local position (dialog copy uses this). */
  localBehind: boolean;
}

const EPSILON = 0.005;

export function chooseRestoreTarget(
  local: RestoreCandidate | undefined,
  server: RestoreCandidate | undefined,
  furthest: RestoreCandidate | undefined,
  eps: number = EPSILON,
): RestoreDecision {
  const candidates = [local, server, furthest].filter((c): c is RestoreCandidate => c !== undefined);
  if (candidates.length === 0) return { target: null, askUser: false, localBehind: false };
  const target = [...candidates].sort((a, b) => b.percentage - a.percentage || b.updatedAt - a.updatedAt)[0]!;
  const localBehind = local !== undefined && target.percentage > local.percentage;
  // A device still at the start (or merely at a stale 0% record) has no position
  // worth preserving — it follows the server without a question.
  const askUser =
    target !== local && localBehind && target.percentage - local.percentage > eps && local.percentage > eps;
  return { target, askUser, localBehind };
}
