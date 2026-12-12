import { PROD_SITE_ENVS, Context } from './context';
import { createFetch, ErrorFactory, FetchError } from './fetch';
import { TokenPolicy } from './accesstoken';

/**
 * OIDC trusts and the OIDC token exchange (ADR-0075). The trust shapes are
 * written from the `/trusts` routes of token-service (`src/api_trusts.ts` and
 * `src/trusts/store.ts`); the exchange from the `urn:ietf:params:oauth:grant-type:token-exchange`
 * branch of `POST /api/connect/token` in osaas-auth (`src/exchange.ts`). The
 * server validates everything; nothing here does.
 *
 * A trust holds no secret. The exchange sends an identity token to osaas-auth
 * and receives a short-lived access token: neither value is ever logged or put
 * into an error message by this module.
 */

export type OidcTrustStatus = 'active' | 'disabled';

/** The claims a trust may check by exact equality. */
export type OidcClaimCheckKey =
  | 'environment'
  | 'workflow_ref'
  | 'job_workflow_ref'
  | 'repository_owner'
  | 'repository'
  | 'ref';

export interface OidcTrust {
  id: string;
  tenantId: string;
  name: string;
  description: string;
  /** Normalised by the server: https, no trailing slash */
  issuer: string;
  audience: string;
  /** An exact string or one `*` wildcard */
  subject: string;
  claimChecks?: Partial<Record<OidcClaimCheckKey, string>>;
  policy: TokenPolicy;
  policyVersion: number;
  /** 60 to 3600 */
  maxTtlSeconds: number;
  status: OidcTrustStatus;
  /** The acting user id */
  createdBy: string;
  /** ISO-8601 UTC */
  createdAt: string;
  /** ISO-8601 UTC */
  updatedAt: string;
}

export interface CreateOidcTrustBody {
  name: string;
  description: string;
  issuer: string;
  audience: string;
  subject: string;
  claimChecks?: Partial<Record<OidcClaimCheckKey, string>>;
  /** One of template and policy is required. The `full` template is refused. */
  template?: string;
  policy?: TokenPolicy;
  /** 60 to 3600, the server default is 3600 */
  maxTtlSeconds?: number;
}

/**
 * The fields PATCH /trusts/{id} accepts. issuer, audience, subject and
 * claimChecks are immutable: the server answers 400 immutable_field.
 */
export interface OidcTrustPatch {
  name?: string;
  description?: string;
  status?: OidcTrustStatus;
  /** Owner only: a current Owner or Admin of the workspace */
  createdBy?: string;
}

export interface ListOidcTrustsOptions {
  /** 1 to 200, the server default is 50 */
  limit?: number;
  /** The `next` of a previous page, passed through unchanged */
  after?: string;
}

export interface OidcTrustPage {
  items: OidcTrust[];
  scope: 'tenant';
  next?: string;
}

/**
 * Error factory of the `/trusts` calls. token-service answers
 * `{ reason, detail? }` (for example `duplicate_name`, `invalid_issuer` with a
 * detail, `policy_version_mismatch`, `trust_quota_reached`). The message is
 * `reason`, or `reason: detail` when there is a detail; the status becomes
 * `httpCode`.
 */
export const oidcTrustErrorFactory: ErrorFactory = async (response) => {
  if (response.headers.get('content-type')?.includes('application/json')) {
    const res = (await response.json()) as {
      message?: string;
      reason?: string;
      detail?: string;
    } | null;
    const reason = res?.message ?? res?.reason;
    const message =
      reason === undefined
        ? JSON.stringify(res)
        : res?.detail
        ? `${reason}: ${res.detail}`
        : reason;
    return new FetchError({ message, httpCode: response.status });
  }
  return new FetchError({
    message: await response.text(),
    httpCode: response.status
  });
};

function baseUrl(ctx: Context): string {
  return `https://token.svc.${ctx.getPlatformEnvironment()}.osaas.io`;
}

function readHeaders(ctx: Context): Record<string, string> {
  return { 'x-pat-jwt': `Bearer ${ctx.getPersonalAccessToken()}` };
}

function jsonHeaders(ctx: Context): Record<string, string> {
  return { ...readHeaders(ctx), 'Content-Type': 'application/json' };
}

function trustUrl(ctx: Context, id: string, suffix = ''): URL {
  return new URL(`/trusts/${encodeURIComponent(id)}${suffix}`, baseUrl(ctx));
}

/**
 * Create an OIDC trust: identities of `issuer` with `audience` and a matching
 * `subject` may exchange their identity token for a short-lived token with the
 * trust's policy. Owner or Admin only.
 * @memberof module:@osaas/client-core
 * @param {Context} ctx - Open Source Cloud configuration context
 * @param {CreateOidcTrustBody} body - The trust
 */
export async function createOidcTrust(
  ctx: Context,
  body: CreateOidcTrustBody
): Promise<OidcTrust> {
  return createFetch<OidcTrust>(
    new URL('/trusts', baseUrl(ctx)),
    { method: 'POST', headers: jsonHeaders(ctx), body: JSON.stringify(body) },
    oidcTrustErrorFactory
  );
}

/**
 * List one page of the OIDC trusts of the workspace. Follow `next` (pass it as
 * `after`) for more.
 * @memberof module:@osaas/client-core
 */
export async function listOidcTrusts(
  ctx: Context,
  opts?: ListOidcTrustsOptions
): Promise<OidcTrustPage> {
  const url = new URL('/trusts', baseUrl(ctx));
  if (opts?.limit !== undefined) {
    url.searchParams.set('limit', String(opts.limit));
  }
  if (opts?.after) {
    url.searchParams.set('after', opts.after);
  }
  return createFetch<OidcTrustPage>(
    url,
    { method: 'GET', headers: readHeaders(ctx) },
    oidcTrustErrorFactory
  );
}

/**
 * Get one OIDC trust. A trust of another workspace answers 404.
 * @memberof module:@osaas/client-core
 */
export async function getOidcTrust(
  ctx: Context,
  id: string
): Promise<OidcTrust> {
  return createFetch<OidcTrust>(
    trustUrl(ctx, id),
    { method: 'GET', headers: readHeaders(ctx) },
    oidcTrustErrorFactory
  );
}

/**
 * Change name, description or status of a trust. Disabling a trust revokes the
 * tokens it minted. Issuer, audience, subject and claim checks cannot change.
 * @memberof module:@osaas/client-core
 */
export async function updateOidcTrust(
  ctx: Context,
  id: string,
  patch: OidcTrustPatch
): Promise<OidcTrust> {
  return createFetch<OidcTrust>(
    trustUrl(ctx, id),
    { method: 'PATCH', headers: jsonHeaders(ctx), body: JSON.stringify(patch) },
    oidcTrustErrorFactory
  );
}

/**
 * Replace the policy of a trust, from a template or a policy. Fails with a 409
 * FetchError (`policy_version_mismatch`) when `expectedVersion` is not the
 * current policyVersion. Tokens already minted keep their policy.
 * @memberof module:@osaas/client-core
 */
export async function replaceOidcTrustPolicy(
  ctx: Context,
  id: string,
  policy: { policy: TokenPolicy } | { template: string },
  expectedVersion: number
): Promise<OidcTrust> {
  return createFetch<OidcTrust>(
    trustUrl(ctx, id, '/policy'),
    {
      method: 'PUT',
      headers: jsonHeaders(ctx),
      body: JSON.stringify({ ...policy, expectedVersion })
    },
    oidcTrustErrorFactory
  );
}

/**
 * Delete a trust and revoke the tokens it minted.
 * @memberof module:@osaas/client-core
 */
export async function deleteOidcTrust(ctx: Context, id: string): Promise<void> {
  // No Content-Type on DELETE: Fastify rejects an empty JSON body.
  await createFetch<unknown>(
    trustUrl(ctx, id),
    { method: 'DELETE', headers: readHeaders(ctx) },
    oidcTrustErrorFactory
  );
}

export const TOKEN_EXCHANGE_GRANT =
  'urn:ietf:params:oauth:grant-type:token-exchange';
export const JWT_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:jwt';

/** The response of a successful exchange, as osaas-auth sends it. */
export interface OidcTokenExchangeResult {
  access_token: string;
  issued_token_type: string;
  token_type: string;
  /** Seconds until the access token expires */
  expires_in: number;
}

/**
 * An exchange that osaas-auth refused, or that could not be completed. The
 * `error` is the RFC 6749 error code (`invalid_grant`, `invalid_request`,
 * `unsupported_grant_type`, `access_denied`, `rate_limit_exceeded`,
 * `temporarily_unavailable`). The message never holds the identity token or an
 * access token.
 */
export class OidcExchangeError extends FetchError {
  error?: string;
  /** Seconds, from the Retry-After header of a 429 */
  retryAfter?: number;

  constructor({
    message,
    httpCode,
    error,
    retryAfter
  }: {
    message: string;
    httpCode?: number;
    error?: string;
    retryAfter?: number;
  }) {
    super({ message, httpCode });
    this.name = 'OidcExchangeError';
    this.error = error;
    this.retryAfter = retryAfter;
  }
}

const INVALID_GRANT_HELP =
  "the identity token was not accepted, check the trust's issuer, audience and subject";

/** Message for an RFC 6749 error of the exchange. */
export function describeOidcExchangeError(
  error: string,
  description?: string
): string {
  if (error === 'invalid_grant') {
    return `invalid_grant: ${INVALID_GRANT_HELP}`;
  }
  return description ? `${error}: ${description}` : error;
}

const oidcExchangeErrorFactory: ErrorFactory = async (response) => {
  const retryAfterRaw = Number.parseInt(
    response.headers.get('retry-after') ?? '',
    10
  );
  const retryAfter = Number.isInteger(retryAfterRaw)
    ? retryAfterRaw
    : undefined;
  if (response.headers.get('content-type')?.includes('application/json')) {
    const body = (await response.json().catch(() => null)) as {
      error?: unknown;
      error_description?: unknown;
    } | null;
    if (body && typeof body.error === 'string') {
      const description =
        typeof body.error_description === 'string'
          ? body.error_description
          : undefined;
      return new OidcExchangeError({
        message: describeOidcExchangeError(body.error, description),
        httpCode: response.status,
        error: body.error,
        retryAfter
      });
    }
  }
  // Not an RFC 6749 body: say what happened and do not echo the body.
  return new OidcExchangeError({
    message: `the token exchange failed with HTTP ${response.status}`,
    httpCode: response.status,
    retryAfter
  });
};

/** The osaas-auth base URL of an environment, as `osc login` uses it. */
export function authBaseUrl(environment = 'prod'): string {
  if (!environment || PROD_SITE_ENVS.includes(environment)) {
    return 'https://app.osaas.io';
  }
  return `https://app.${environment}.osaas.io`;
}

/**
 * Exchange an OIDC identity token (for example the one GitHub Actions issues to
 * a job) for a short-lived OSC access token, through the RFC 8693 token
 * exchange of `POST /api/connect/token`. Needs no OSC credential: the identity
 * token is the credential, and a trust in the workspace decides the access.
 *
 * Rejects with an {@link OidcExchangeError}. A rejected `invalid_grant` is the
 * same answer for every reason (unknown issuer, wrong audience, no matching
 * subject, expired or replayed token, ambiguous trust), so the message points
 * at the trust's issuer, audience and subject.
 * @memberof module:@osaas/client-core
 * @param {object} params
 * @param {string} params.subjectToken - The OIDC identity token (a JWT)
 * @param {string} [params.environment] - Environment, default prod
 */
export async function exchangeOidcToken({
  subjectToken,
  environment
}: {
  subjectToken: string;
  environment?: string;
}): Promise<OidcTokenExchangeResult> {
  if (!subjectToken) {
    throw new OidcExchangeError({ message: 'the identity token is empty' });
  }
  const url = new URL('/api/connect/token', authBaseUrl(environment));
  let result: unknown;
  try {
    result = await createFetch<unknown>(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: TOKEN_EXCHANGE_GRANT,
          subject_token: subjectToken,
          subject_token_type: JWT_TOKEN_TYPE
        }).toString()
      },
      oidcExchangeErrorFactory
    );
  } catch (err) {
    if (err instanceof OidcExchangeError) throw err;
    // A network failure. The identity token is removed from the text in case
    // an HTTP stack ever echoes the request.
    const cause = err instanceof Error ? err.message : 'unknown error';
    throw new OidcExchangeError({
      message: `could not reach ${url.host}: ${cause
        .split(subjectToken)
        .join('[redacted]')}`
    });
  }
  const body = result as Partial<OidcTokenExchangeResult> | null;
  if (
    !body ||
    typeof body !== 'object' ||
    typeof body.access_token !== 'string' ||
    body.access_token === ''
  ) {
    throw new OidcExchangeError({
      message: 'the token exchange answered without an access token'
    });
  }
  return body as OidcTokenExchangeResult;
}
