import type {
  DeletionNoticeMarker,
  TenantPlan,
  TenantTokenCount
} from './money';

export const TOKEN_SUSPEND_THRESHOLD = -200;

const FREE_PLAN = 'FREE';
const PAID_SELF_SERVICE_PLANS = ['PERSONAL', 'PROFESSIONAL', 'BUSINESS'];

/**
 * Whether the token-balance sweep may suspend instances for a tenant on this
 * plan. Allowlist: FREE (always, regardless of flags) and the self-service
 * paid plans PERSONAL, PROFESSIONAL and BUSINESS. A paid tenant that is a
 * managed reseller sub-workspace, or has the sub-workspace billing exception
 * (billed off-platform), is skipped. ENTERPRISE, unknown plan types and
 * tenants without a plan record are never suspended by the sweep.
 */
export function isSuspendableByTokenBalance(plan?: TenantPlan): boolean {
  if (!plan) return false;
  if (plan.planType === FREE_PLAN) return true;
  if (!PAID_SELF_SERVICE_PLANS.includes(plan.planType)) return false;
  return !plan.managedTenant && !plan.subWorkspaceBillingException;
}

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Paid deletion floor. Mirror of osaas-cron
 * `src/server/mail/tokenSuspendPolicy.ts`: the two copies change together, by
 * hand, in the same release.
 */
/** What the Terms promise: no deletion earlier than 30 days after the first notice. */
export const DELETION_NOTICE_PERIOD_DAYS = 30;
/** What the Terms promise: the final warning precedes deletion by 48 hours. */
export const FINAL_WARNING_PROMISE_HOURS = 48;
/** A final warning is valid for this long after the time it states. */
export const FINAL_WARNING_VALID_DAYS = 7;

/** A paid self-service workspace: suspendable and not on the FREE plan. */
export function isPausablePaidPlan(plan?: TenantPlan): boolean {
  return (
    !!plan && plan.planType !== FREE_PLAN && isSuspendableByTokenBalance(plan)
  );
}

export type DeletionGateReason =
  | 'no-notice'
  | 'before-30-days'
  | 'no-final-warning'
  | 'final-warning-younger-than-48h'
  | 'before-stated-time'
  | 'final-warning-expired';

export type DeletionGate =
  | { due: true }
  | {
      due: false;
      reason: DeletionGateReason;
      /** Earliest time the gate could open, when it can be told. */
      earliestDueAt?: Date;
    };

function parse(value?: string): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * Whether the sweep may delete a paid self-service workspace now. All must hold:
 *  - the first notice marker exists and is at least 30 days old;
 *  - a final warning for the same notice exists (sent at or after the notice)
 *    and is older than 48 hours;
 *  - now >= the deletion time the final warning states, and
 *    now <= that time + 7 days (a stale warning needs a new one).
 * A missing or unparsable value fails closed. A marker that was cleared (balance
 * above zero) has no fields, so it is "no-notice".
 */
export function evaluateDeletionGate(
  marker: DeletionNoticeMarker | undefined,
  now: Date
): DeletionGate {
  const noticeAt = parse(marker?.deletionNoticeSentAt);
  if (!noticeAt) return { due: false, reason: 'no-notice' };
  const floor = new Date(
    noticeAt.getTime() + DELETION_NOTICE_PERIOD_DAYS * DAY_MS
  );
  if (now.getTime() < floor.getTime()) {
    return { due: false, reason: 'before-30-days', earliestDueAt: floor };
  }
  const warnedAt = parse(marker?.finalWarningSentAt);
  const statedAt = parse(marker?.finalWarningDeletionAt);
  if (!warnedAt || !statedAt || warnedAt.getTime() < noticeAt.getTime()) {
    return { due: false, reason: 'no-final-warning' };
  }
  const warningMature = new Date(
    warnedAt.getTime() + FINAL_WARNING_PROMISE_HOURS * HOUR_MS
  );
  if (now.getTime() <= warningMature.getTime()) {
    return {
      due: false,
      reason: 'final-warning-younger-than-48h',
      earliestDueAt: new Date(
        Math.max(warningMature.getTime(), statedAt.getTime())
      )
    };
  }
  if (now.getTime() < statedAt.getTime()) {
    return {
      due: false,
      reason: 'before-stated-time',
      earliestDueAt: statedAt
    };
  }
  if (now.getTime() > statedAt.getTime() + FINAL_WARNING_VALID_DAYS * DAY_MS) {
    return { due: false, reason: 'final-warning-expired' };
  }
  return { due: true };
}

/** Grace period for an ever-paid FREE workspace: pause no earlier than this long after the notice. */
export const FREE_EVER_PAID_GRACE_DAYS = 14;

/**
 * An ever-paid FREE workspace as far as the sweep can tell: on the FREE plan
 * with an open frozen-balance episode (`frozenAt` in GET /tokencount, set by
 * the money-manager token freeze for ever-paid FREE workspaces). `everPaidAt`
 * itself is not exposed by any API the CLI can call.
 */
export function isFrozenFreeWorkspace(
  plan: TenantPlan | undefined,
  tokenCount: Pick<TenantTokenCount, 'frozenAt'>
): boolean {
  return plan?.planType === FREE_PLAN && !!tokenCount.frozenAt;
}

export type FreeGraceGateReason =
  | 'no-notice'
  /** The marker is older than the freeze episode: a paid-era notice. */
  | 'stale-notice'
  | 'within-grace-period';

export type FreeGraceGate =
  | { due: true }
  | {
      due: false;
      reason: FreeGraceGateReason;
      earliestDueAt?: Date;
    };

/**
 * Whether the sweep may pause an ever-paid FREE workspace (open freeze episode,
 * `frozenAt`) now: only when a notice marker of this episode exists and is at
 * least 14 days old. A marker older than `frozenAt` was written for a paid-plan
 * notice before the downgrade, so it is not a FREE notice: skipped as
 * `stale-notice`. The CLI never clears markers (the osaas-cron duty does); it
 * only skips. Mirror of osaas-cron `evaluateFreePauseGate`. A missing or
 * unparsable value (marker or frozenAt) fails closed.
 */
export function evaluateFreeEverPaidGate(
  frozenAt: string,
  marker: DeletionNoticeMarker | undefined,
  now: Date
): FreeGraceGate {
  const noticeAt = parse(marker?.deletionNoticeSentAt);
  const frozen = parse(frozenAt);
  if (!noticeAt || !frozen) return { due: false, reason: 'no-notice' };
  if (noticeAt.getTime() < frozen.getTime()) {
    return { due: false, reason: 'stale-notice' };
  }
  const due = new Date(noticeAt.getTime() + FREE_EVER_PAID_GRACE_DAYS * DAY_MS);
  if (now.getTime() < due.getTime()) {
    return { due: false, reason: 'within-grace-period', earliestDueAt: due };
  }
  return { due: true };
}
