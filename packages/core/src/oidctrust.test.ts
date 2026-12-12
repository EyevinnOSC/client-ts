import { Context } from './context';
import { FetchError } from './fetch';
import {
  OidcExchangeError,
  authBaseUrl,
  createOidcTrust,
  deleteOidcTrust,
  exchangeOidcToken,
  getOidcTrust,
  listOidcTrusts,
  replaceOidcTrustPolicy,
  updateOidcTrust
} from './oidctrust';

const mockFetch = jest.fn();
const realFetch = global.fetch;

const OIDC_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyZXBvIn0.c2lnbmF0dXJl';
const ACCESS_TOKEN = 'access-token-value-do-not-use';
const policy = {
  version: 1 as const,
  statements: [{ actions: ['myapps:read'], resources: ['myapps/*'] }]
};
const trust = {
  id: 't1',
  tenantId: 'tenant',
  name: 'ci',
  description: 'CI deploy',
  issuer: 'https://token.actions.githubusercontent.com',
  audience: 'https://app.osaas.io',
  subject: 'repo:acme/app:ref:refs/heads/main',
  policy,
  policyVersion: 1,
  maxTtlSeconds: 3600,
  status: 'active',
  createdBy: 'user',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z'
};

const json = (status: number, body: unknown, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });

beforeEach(() => {
  mockFetch.mockReset();
  global.fetch = mockFetch as unknown as typeof fetch;
});
afterAll(() => {
  global.fetch = realFetch;
});

describe.each([
  ['dev', 'https://token.svc.dev.osaas.io'],
  ['prod-se', 'https://token.svc.prod.osaas.io']
])('OIDC trust SDK against %s', (environment, base) => {
  const ctx = new Context({ personalAccessToken: 'fake-pat', environment });

  const call = (n = 0) => {
    const [url, init] = mockFetch.mock.calls[n];
    return { url: String(url), init: init as RequestInit };
  };
  const headers = (n = 0) => call(n).init.headers as Record<string, string>;

  test('createOidcTrust sends POST /trusts with the body', async () => {
    mockFetch.mockResolvedValue(json(201, trust));
    const body = {
      name: 'ci',
      description: 'CI deploy',
      issuer: trust.issuer,
      audience: trust.audience,
      subject: trust.subject,
      claimChecks: { environment: 'production' as const },
      template: 'deployer',
      maxTtlSeconds: 600
    };
    await expect(createOidcTrust(ctx, body)).resolves.toEqual(trust);
    const { url, init } = call();
    expect(url).toEqual(`${base}/trusts`);
    expect(init.method).toEqual('POST');
    expect(headers()['x-pat-jwt']).toEqual('Bearer fake-pat');
    expect(headers()['Content-Type']).toEqual('application/json');
    expect(JSON.parse(String(init.body))).toEqual(body);
  });

  test('listOidcTrusts sends GET with limit and after, and none without', async () => {
    mockFetch.mockImplementation(async () =>
      json(200, { items: [trust], scope: 'tenant' })
    );
    await listOidcTrusts(ctx, { limit: 10, after: 'abc' });
    expect(call().url).toEqual(`${base}/trusts?limit=10&after=abc`);
    expect(call().init.method).toEqual('GET');
    expect(headers()['x-pat-jwt']).toEqual('Bearer fake-pat');
    await listOidcTrusts(ctx);
    expect(call(1).url).toEqual(`${base}/trusts`);
  });

  test('getOidcTrust sends GET and encodes the id', async () => {
    mockFetch.mockResolvedValue(json(200, trust));
    await getOidcTrust(ctx, 'a/b');
    expect(call().url).toEqual(`${base}/trusts/a%2Fb`);
    expect(call().init.method).toEqual('GET');
  });

  test('updateOidcTrust sends PATCH with the patch', async () => {
    mockFetch.mockResolvedValue(json(200, { ...trust, status: 'disabled' }));
    const res = await updateOidcTrust(ctx, 't1', { status: 'disabled' });
    expect(res.status).toEqual('disabled');
    expect(call().url).toEqual(`${base}/trusts/t1`);
    expect(call().init.method).toEqual('PATCH');
    expect(JSON.parse(String(call().init.body))).toEqual({
      status: 'disabled'
    });
  });

  test('replaceOidcTrustPolicy sends PUT with policy and expectedVersion', async () => {
    mockFetch.mockResolvedValue(json(200, { ...trust, policyVersion: 4 }));
    await replaceOidcTrustPolicy(ctx, 't1', { policy }, 3);
    expect(call().url).toEqual(`${base}/trusts/t1/policy`);
    expect(call().init.method).toEqual('PUT');
    expect(JSON.parse(String(call().init.body))).toEqual({
      policy,
      expectedVersion: 3
    });
  });

  test('replaceOidcTrustPolicy accepts a template', async () => {
    mockFetch.mockResolvedValue(json(200, trust));
    await replaceOidcTrustPolicy(ctx, 't1', { template: 'viewer' }, 1);
    expect(JSON.parse(String(call().init.body))).toEqual({
      template: 'viewer',
      expectedVersion: 1
    });
  });

  test('deleteOidcTrust sends DELETE without Content-Type and body', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(deleteOidcTrust(ctx, 't1')).resolves.toBeUndefined();
    expect(call().url).toEqual(`${base}/trusts/t1`);
    expect(call().init.method).toEqual('DELETE');
    expect(headers()['Content-Type']).toBeUndefined();
    expect(call().init.body).toBeUndefined();
  });
});

describe('OIDC trust errors', () => {
  const ctx = new Context({
    personalAccessToken: 'fake-pat',
    environment: 'dev'
  });

  test.each([
    [
      400,
      { reason: 'invalid_issuer', detail: 'issuer must use https' },
      'invalid_issuer: issuer must use https'
    ],
    [
      400,
      { reason: 'immutable_field', detail: 'issuer is immutable' },
      'immutable_field: issuer is immutable'
    ],
    [403, { reason: 'owner_or_admin_required' }, 'owner_or_admin_required'],
    [
      403,
      { reason: 'policy exceeds the permissions of the caller' },
      'policy exceeds the permissions of the caller'
    ],
    [404, { reason: 'trust_not_found' }, 'trust_not_found'],
    [409, { reason: 'duplicate_name' }, 'duplicate_name'],
    [409, { reason: 'policy_version_mismatch' }, 'policy_version_mismatch'],
    [429, { reason: 'trust_quota_reached' }, 'trust_quota_reached'],
    [503, { reason: 'revocation_unavailable' }, 'revocation_unavailable']
  ])(
    '%i %j becomes a FetchError with reason and httpCode',
    async (status, body, message) => {
      mockFetch.mockResolvedValue(json(status, body));
      const err = await createOidcTrust(ctx, {
        name: 'n',
        description: 'd',
        issuer: 'https://i.example',
        audience: 'a',
        subject: 's',
        template: 'viewer'
      }).catch((e) => e);
      expect(err).toBeInstanceOf(FetchError);
      expect(err.message).toEqual(message);
      expect(err.httpCode).toEqual(status);
    }
  );

  test('503 token store not configured keeps its reason', async () => {
    mockFetch.mockResolvedValue(
      json(503, { reason: 'token store not configured' })
    );
    await expect(listOidcTrusts(ctx)).rejects.toMatchObject({
      message: 'token store not configured',
      httpCode: 503
    });
  });

  test('a non-JSON error body becomes the message', async () => {
    mockFetch.mockResolvedValue(new Response('bad gateway', { status: 502 }));
    await expect(getOidcTrust(ctx, 't1')).rejects.toMatchObject({
      message: 'bad gateway',
      httpCode: 502
    });
  });

  test('delete surfaces a 503 revocation_unavailable', async () => {
    mockFetch.mockResolvedValue(
      json(503, { reason: 'revocation_unavailable' })
    );
    await expect(deleteOidcTrust(ctx, 't1')).rejects.toMatchObject({
      message: 'revocation_unavailable',
      httpCode: 503
    });
  });
});

describe('authBaseUrl', () => {
  test.each([
    [undefined, 'https://app.osaas.io'],
    ['prod', 'https://app.osaas.io'],
    ['prod-se', 'https://app.osaas.io'],
    ['dev', 'https://app.dev.osaas.io']
  ])('%s', (env, expected) => {
    expect(authBaseUrl(env)).toEqual(expected);
  });
});

describe('exchangeOidcToken', () => {
  const okBody = {
    access_token: ACCESS_TOKEN,
    issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    token_type: 'Bearer',
    expires_in: 3599
  };

  test('posts the RFC 8693 form and returns the token', async () => {
    mockFetch.mockResolvedValue(json(200, okBody));
    await expect(
      exchangeOidcToken({ subjectToken: OIDC_TOKEN })
    ).resolves.toEqual(okBody);
    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toEqual('https://app.osaas.io/api/connect/token');
    expect(init.method).toEqual('POST');
    expect(init.headers['Content-Type']).toEqual(
      'application/x-www-form-urlencoded'
    );
    const form = new URLSearchParams(init.body);
    expect(form.get('grant_type')).toEqual(
      'urn:ietf:params:oauth:grant-type:token-exchange'
    );
    expect(form.get('subject_token')).toEqual(OIDC_TOKEN);
    expect(form.get('subject_token_type')).toEqual(
      'urn:ietf:params:oauth:token-type:jwt'
    );
    expect(init.headers['x-pat-jwt']).toBeUndefined();
  });

  test('uses the app host of the environment', async () => {
    mockFetch.mockResolvedValue(json(200, okBody));
    await exchangeOidcToken({ subjectToken: OIDC_TOKEN, environment: 'dev' });
    expect(String(mockFetch.mock.calls[0][0])).toEqual(
      'https://app.dev.osaas.io/api/connect/token'
    );
  });

  test('invalid_grant is explained and keeps the code', async () => {
    mockFetch.mockResolvedValue(
      json(400, {
        error: 'invalid_grant',
        error_description: 'The identity token was not accepted'
      })
    );
    const err = await exchangeOidcToken({ subjectToken: OIDC_TOKEN }).catch(
      (e) => e
    );
    expect(err).toBeInstanceOf(OidcExchangeError);
    expect(err).toBeInstanceOf(FetchError);
    expect(err.error).toEqual('invalid_grant');
    expect(err.httpCode).toEqual(400);
    expect(err.message).toEqual(
      "invalid_grant: the identity token was not accepted, check the trust's issuer, audience and subject"
    );
  });

  test.each([
    [400, 'invalid_request', 'subject_token is required'],
    [400, 'unsupported_grant_type', "Grant type 'x' is not supported."],
    [403, 'access_denied', 'tenant suspended'],
    [
      503,
      'temporarily_unavailable',
      'The service is temporarily unavailable; please retry.'
    ]
  ])('%i %s shows code and description', async (status, error, description) => {
    mockFetch.mockResolvedValue(
      json(status, { error, error_description: description })
    );
    const err = await exchangeOidcToken({ subjectToken: OIDC_TOKEN }).catch(
      (e) => e
    );
    expect(err.message).toEqual(`${error}: ${description}`);
    expect(err.error).toEqual(error);
    expect(err.httpCode).toEqual(status);
  });

  test('429 carries Retry-After', async () => {
    mockFetch.mockResolvedValue(
      json(
        429,
        {
          error: 'rate_limit_exceeded',
          error_description: 'Too many token exchanges, retry later'
        },
        { 'retry-after': '60' }
      )
    );
    const err = await exchangeOidcToken({ subjectToken: OIDC_TOKEN }).catch(
      (e) => e
    );
    expect(err.error).toEqual('rate_limit_exceeded');
    expect(err.retryAfter).toEqual(60);
    expect(err.httpCode).toEqual(429);
  });

  test('a non-RFC 6749 body is not echoed', async () => {
    mockFetch.mockResolvedValue(
      new Response(`<html>${OIDC_TOKEN}</html>`, { status: 500 })
    );
    const err = await exchangeOidcToken({ subjectToken: OIDC_TOKEN }).catch(
      (e) => e
    );
    expect(err).toBeInstanceOf(OidcExchangeError);
    expect(err.message).toEqual('the token exchange failed with HTTP 500');
    expect(err.message).not.toContain(OIDC_TOKEN);
  });

  test('a network failure names the host and never the identity token', async () => {
    mockFetch.mockRejectedValue(
      new TypeError(`fetch failed for ${OIDC_TOKEN}`)
    );
    const err = await exchangeOidcToken({ subjectToken: OIDC_TOKEN }).catch(
      (e) => e
    );
    expect(err).toBeInstanceOf(OidcExchangeError);
    expect(err.message).toContain('could not reach app.osaas.io');
    expect(err.message).not.toContain(OIDC_TOKEN);
  });

  test('a 200 without an access token is an error', async () => {
    mockFetch.mockResolvedValue(json(200, { token_type: 'Bearer' }));
    await expect(
      exchangeOidcToken({ subjectToken: OIDC_TOKEN })
    ).rejects.toThrow('the token exchange answered without an access token');
  });

  test('an empty identity token is refused before any request', async () => {
    await expect(exchangeOidcToken({ subjectToken: '' })).rejects.toThrow(
      'the identity token is empty'
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('no error of any class holds the identity or access token', async () => {
    const answers = [
      json(400, { error: 'invalid_grant', error_description: OIDC_TOKEN }),
      json(200, { token_type: 'Bearer', note: ACCESS_TOKEN }),
      new Response(OIDC_TOKEN, { status: 502 })
    ];
    for (const answer of answers) {
      mockFetch.mockResolvedValueOnce(answer);
      const err = await exchangeOidcToken({ subjectToken: OIDC_TOKEN }).catch(
        (e) => e
      );
      expect(JSON.stringify([err.message, err.error])).not.toContain(
        OIDC_TOKEN
      );
      expect(err.message).not.toContain(ACCESS_TOKEN);
    }
  });
});
