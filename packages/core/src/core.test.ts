import { Context } from './context';
import {
  createInstance,
  getInstance,
  isValidInstanceName,
  removeInstance,
  saveSecret,
  waitForInstanceReady
} from './core';
import {
  InvalidName,
  InstanceReadyTimeoutError,
  UnauthorizedError
} from './errors';
import { createFetch, FetchError } from './fetch';

jest.mock('./fetch', () => ({
  ...jest.requireActual('./fetch'),
  createFetch: jest.fn()
}));

describe('Core functionalities', () => {
  afterAll(() => {
    jest.clearAllMocks();
  });

  test('validate instance name', () => {
    expect(isValidInstanceName('myinstance')).toEqual(true);
    expect(isValidInstanceName('my-instance')).toEqual(false);
  });

  test('an instance with an invalid name cannot be created', async () => {
    await expect(
      createInstance(
        new Context({ personalAccessToken: 'dummy' }),
        'eyevinn-test-adserver',
        'my-token',
        {
          name: 'my-instance'
        }
      )
    ).rejects.toThrow(new InvalidName('my-instance'));
    expect(createFetch).not.toHaveBeenCalled();
  });

  test('an instance with an valid name can be created', async () => {
    await expect(
      createInstance(
        new Context({ personalAccessToken: 'dummy' }),
        'eyevinn-test-adserver',
        'my-token',
        {
          name: 'myinstance'
        }
      )
    ).rejects.not.toThrow(new InvalidName('myinstance'));
    expect(createFetch).toHaveBeenCalled();
  });
});

describe('removeInstance', () => {
  const mockCreateFetch = createFetch as jest.MockedFunction<
    typeof createFetch
  >;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const ctx = new Context({ personalAccessToken: 'dummy' });

  test("returns 'success' when the DELETE call resolves", async () => {
    // First call: getService (catalog subscription list)
    mockCreateFetch.mockResolvedValueOnce([
      { serviceId: 'eyevinn-test-adserver', apiUrl: 'https://api.example.com' }
    ]);
    // Second call: the DELETE itself
    mockCreateFetch.mockResolvedValueOnce(undefined);

    const result = await removeInstance(
      ctx,
      'eyevinn-test-adserver',
      'myinstance',
      'my-token'
    );
    expect(result).toBe('success');
  });

  test("returns 'alreadyAbsent' when the DELETE responds with 404", async () => {
    // First call: getService
    mockCreateFetch.mockResolvedValueOnce([
      { serviceId: 'eyevinn-test-adserver', apiUrl: 'https://api.example.com' }
    ]);
    // Second call: DELETE throws FetchError 404
    mockCreateFetch.mockRejectedValueOnce(
      new FetchError({ message: 'Not Found', httpCode: 404 })
    );

    const result = await removeInstance(
      ctx,
      'eyevinn-test-adserver',
      'myinstance',
      'my-token'
    );
    expect(result).toBe('alreadyAbsent');
  });

  test('rethrows non-404 FetchErrors', async () => {
    // First call: getService
    mockCreateFetch.mockResolvedValueOnce([
      { serviceId: 'eyevinn-test-adserver', apiUrl: 'https://api.example.com' }
    ]);
    // Second call: DELETE throws FetchError 500
    mockCreateFetch.mockRejectedValueOnce(
      new FetchError({ message: 'Internal Server Error', httpCode: 500 })
    );

    await expect(
      removeInstance(ctx, 'eyevinn-test-adserver', 'myinstance', 'my-token')
    ).rejects.toThrow(FetchError);
  });
});

describe('site-scoped calls (deploy-manager) still use environment, not platformEnv', () => {
  const mockCreateFetch = createFetch as jest.MockedFunction<
    typeof createFetch
  >;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('saveSecret targets deploy.svc.<environment>, not platformEnv, even when they diverge on prod-se', async () => {
    const ctx = new Context({
      personalAccessToken: 'dummy',
      environment: 'prod-se'
    });
    // platformEnv should have collapsed to 'prod' for this context, while
    // environment (site) stays 'prod-se' — saveSecret must follow the site.
    expect(ctx.getPlatformEnvironment()).toBe('prod');
    expect(ctx.getEnvironment()).toBe('prod-se');

    mockCreateFetch.mockResolvedValueOnce(undefined);

    await saveSecret('eyevinn-test-adserver', 'my-secret', 'value', ctx);

    expect(mockCreateFetch).toHaveBeenCalledTimes(1);
    const calledUrl = mockCreateFetch.mock.calls[0][0] as URL;
    expect(calledUrl.hostname).toBe('deploy.svc.prod-se.osaas.io');
  });
});

describe('waitForInstanceReady when a request fails', () => {
  const mockCreateFetch = createFetch as jest.MockedFunction<
    typeof createFetch
  >;
  const ctx = new Context({ personalAccessToken: 'dummy' });
  const serviceId = 'eyevinn-test-adserver';
  const socketError = () => new FetchError({ message: 'fetch failed' });
  const httpError = (httpCode: number) =>
    new FetchError({ message: 'error', httpCode });

  type Replies = Partial<
    Record<'token' | 'instance' | 'health', Array<unknown>>
  >;

  // Each request takes the next queued reply, then the successful default
  const platform = (replies: Replies) => {
    mockCreateFetch.mockImplementation(async (url) => {
      const { hostname, pathname } = new URL(url.toString());
      const request = hostname.startsWith('token.')
        ? 'token'
        : pathname.startsWith('/health/')
        ? 'health'
        : pathname.endsWith('/myinstance')
        ? 'instance'
        : 'subscriptions';
      if (request === 'subscriptions') {
        return [{ serviceId, apiUrl: 'https://api.example.com/instance' }];
      }
      const reply = replies[request]?.shift();
      if (reply instanceof Error) throw reply;
      if (reply) return reply;
      if (request === 'token') return { token: 'sat' };
      if (request === 'instance') return { name: 'myinstance' };
      return { status: 'running' };
    });
  };

  const wait = (timeoutMs = 10_000) =>
    waitForInstanceReady(serviceId, 'myinstance', ctx, {
      timeoutMs,
      pollIntervalMs: 1
    });

  const requests = (path: string) =>
    mockCreateFetch.mock.calls.filter(([url]) => url.toString().includes(path))
      .length;

  beforeEach(() => {
    mockCreateFetch.mockReset();
  });

  test.each([
    ['a health poll with a socket error', { health: [socketError()] }],
    ['a health poll with a 503', { health: [httpError(503)] }],
    ['an instance read with a socket error', { instance: [socketError()] }],
    ['an instance read with a 502', { instance: [httpError(502)] }],
    ['a token request with a socket error', { token: [socketError()] }]
  ])('keeps polling after %s', async (_, replies: Replies) => {
    platform(replies);

    await expect(wait()).resolves.toBeUndefined();
    expect(requests('/health/')).toBeGreaterThanOrEqual(1);
  });

  test('ends at once with "not found" when the instance read is a 404', async () => {
    platform({ instance: [httpError(404)] });

    await expect(wait()).rejects.toThrow(
      `Instance myinstance of service ${serviceId} not found`
    );
    expect(requests('/myinstance')).toBe(1);
  });

  test('ends at once with UnauthorizedError on a 401', async () => {
    platform({ instance: [httpError(401)] });

    await expect(wait()).rejects.toThrow(UnauthorizedError);
    expect(requests('/myinstance')).toBe(1);
  });

  test('ends at once on another 4xx from the health poll', async () => {
    platform({ health: [httpError(403)] });

    await expect(wait()).rejects.toMatchObject({ httpCode: 403 });
    expect(requests('/health/')).toBe(1);
  });

  test('times out with the last error as cause when every poll fails', async () => {
    const last = socketError();
    platform({ health: Array(1000).fill(last) });

    const error = await wait(50).catch((err) => err);
    expect(error).toBeInstanceOf(InstanceReadyTimeoutError);
    expect(error.cause).toBe(last);
  });
});

describe('getInstance', () => {
  const mockCreateFetch = createFetch as jest.MockedFunction<
    typeof createFetch
  >;
  const ctx = new Context({ personalAccessToken: 'dummy' });

  beforeEach(() => {
    mockCreateFetch.mockReset();
    mockCreateFetch.mockResolvedValueOnce([
      { serviceId: 'eyevinn-test-adserver', apiUrl: 'https://api.example.com' }
    ]);
  });

  test('still returns undefined when the read fails', async () => {
    mockCreateFetch.mockRejectedValueOnce(
      new FetchError({ message: 'fetch failed' })
    );

    await expect(
      getInstance(ctx, 'eyevinn-test-adserver', 'myinstance', 'sat')
    ).resolves.toBeUndefined();
  });
});
