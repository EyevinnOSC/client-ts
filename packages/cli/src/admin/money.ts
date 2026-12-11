import { createFetch } from '@osaas/client-core';
import { apiKey } from './token';

export type TenantTokenCount = {
  tenantId: string;
  tokenCount: number;
  availableTokens: number;
  remainingTokens: number;
  /**
   * Present only while an open FREE frozen-balance episode exists (money-manager
   * token freeze, ever-paid FREE workspaces). ISO 8601.
   */
  frozenTokens?: number;
  frozenAt?: string;
  frozenUntil?: string;
};

export type TenantPlan = {
  tenantId: string;
  planType: string;
  managedTenant?: boolean;
  subWorkspaceBillingException?: boolean;
};

export async function getTenantTokenCounts(environment: string) {
  const moneyManagerUrl = `https://money.svc.${environment}.osaas.io`;

  const tokenCounts = await createFetch<TenantTokenCount[]>(
    new URL('/tokencount', moneyManagerUrl),
    {
      method: 'GET',
      headers: {
        accept: 'application/json',
        Authorization: `Bearer ${apiKey()}`
      }
    }
  );
  return tokenCounts;
}

export async function getTenantPlanMap(environment: string) {
  const moneyManagerUrl = `https://money.svc.${environment}.osaas.io`;

  const tenantPlans = await createFetch<TenantPlan[]>(
    new URL('/tenantplan', moneyManagerUrl),
    {
      method: 'GET',
      headers: {
        accept: 'application/json',
        Authorization: `Bearer ${apiKey()}`
      }
    }
  );
  const tenantPlanMap: Record<string, TenantPlan> = {};
  for (const plan of tenantPlans) {
    tenantPlanMap[plan.tenantId] = plan;
  }
  return tenantPlanMap;
}

/**
 * Marker of the paid token-balance floor, kept in the money-manager tenant
 * plan. ISO 8601 strings, each absent when unset. Tenants without any marker
 * are not listed by the route.
 */
export type DeletionNoticeMarker = {
  tenantId: string;
  deletionNoticeSentAt?: string;
  finalWarningSentAt?: string;
  finalWarningDeletionAt?: string;
};

/**
 * Read all deletion-notice markers (GET /deletion-notices, platform API key).
 * A failed read throws: callers must treat that as "unknown", never as an
 * empty list.
 */
export async function getDeletionNoticeMap(environment: string) {
  const moneyManagerUrl = `https://money.svc.${environment}.osaas.io`;

  const markers = await createFetch<DeletionNoticeMarker[]>(
    new URL('/deletion-notices', moneyManagerUrl),
    {
      method: 'GET',
      headers: {
        accept: 'application/json',
        Authorization: `Bearer ${apiKey()}`
      }
    }
  );
  const markerMap: Record<string, DeletionNoticeMarker> = {};
  for (const marker of markers) {
    markerMap[marker.tenantId] = marker;
  }
  return markerMap;
}
