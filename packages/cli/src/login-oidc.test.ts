import * as fs from 'fs';
import * as nodeFs from 'node:fs';
import * as os from 'os';
import * as path from 'path';
import { Command } from 'commander';
import { cmdLogin } from './login';
import { loginWithOidc, redact, workspaceAudience } from './login-oidc';

jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return { ...actual, writeFileSync: jest.fn(), mkdirSync: jest.fn() };
});
jest.mock('node:fs', () => {
  const actual = jest.requireActual('node:fs');
  return { ...actual, writeFileSync: jest.fn(), mkdirSync: jest.fn() };
});

const mockFetch = jest.fn();
const realFetch = global.fetch;

const OIDC_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyZXBvIn0.c2lnbmF0dXJl';
const REQUEST_TOKEN = 'runner-request-token-do-not-use';
const ACCESS_TOKEN = 'access-token-value-do-not-use';
const REQUEST_URL =
  'https://pipelines.actions.githubusercontent.com/abc/_apis/distributedtask/hubs/Actions/plans/1/jobs/2/idtoken?api-version=2.0';

const exchangeOk = {
  access_token: ACCESS_TOKEN,
  issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
  token_type: 'Bearer',
  expires_in: 3599
};

const json = (status: number, body: unknown, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });

type Call = { url: string; init: RequestInit };
let calls: Call[];
let stdout: string[];
let stderr: string[];

/** GitHub's token endpoint and osaas-auth, mocked on one fetch. */
function servers(opts: { github?: () => Response; exchange?: () => Response }) {
  mockFetch.mockImplementation(async (url: URL | string, init: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.startsWith('https://pipelines.actions.githubusercontent.com')) {
      return (opts.github ?? (() => json(200, { value: OIDC_TOKEN })))();
    }
    return (opts.exchange ?? (() => json(200, exchangeOk)))();
  });
}

async function run(...args: string[]) {
  const cli = new Command();
  cli.option('--env <environment>', 'Environment', 'prod');
  cli.option('--json', 'json');
  cli.addCommand(cmdLogin());
  await cli.parseAsync(['node', 'cli', ...args]);
}

const everything = () => [...stdout, ...stderr].join('');

describe('osc login --oidc', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    mockFetch.mockReset();
    global.fetch = mockFetch as unknown as typeof fetch;
    calls = [];
    stdout = [];
    stderr = [];
    process.exitCode = undefined;
    delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    (nodeFs.writeFileSync as jest.Mock).mockReset();
    (nodeFs.mkdirSync as jest.Mock).mockReset();
    jest.spyOn(process.stdout, 'write').mockImplementation(((
      chunk: unknown
    ) => {
      stdout.push(String(chunk));
      return true;
    }) as never);
    jest.spyOn(process.stderr, 'write').mockImplementation(((
      chunk: unknown
    ) => {
      stderr.push(String(chunk));
      return true;
    }) as never);
    jest
      .spyOn(console, 'log')
      .mockImplementation((...a) => void stdout.push(a.join(' ') + '\n'));
    jest
      .spyOn(console, 'error')
      .mockImplementation((...a) => void stderr.push(a.join(' ') + '\n'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    global.fetch = realFetch;
    process.env = originalEnv;
    process.exitCode = undefined;
  });

  describe('GitHub Actions', () => {
    beforeEach(() => {
      process.env.ACTIONS_ID_TOKEN_REQUEST_URL = REQUEST_URL;
      process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = REQUEST_TOKEN;
    });

    it('requests the identity token, exchanges it and prints only the access token', async () => {
      servers({});
      await run('login', '--oidc', '--workspace', 'ws1');
      expect(process.exitCode).toBeUndefined();

      // Request 1: GitHub, a GET with the bearer request token and the audience.
      const gh = new URL(calls[0].url);
      expect(gh.origin + gh.pathname).toBe(
        'https://pipelines.actions.githubusercontent.com/abc/_apis/distributedtask/hubs/Actions/plans/1/jobs/2/idtoken'
      );
      expect(gh.searchParams.get('api-version')).toBe('2.0');
      expect(gh.searchParams.get('audience')).toBe(
        'https://app.osaas.io/workspaces/ws1'
      );
      expect(calls[0].init.method).toBe('GET');
      expect(
        (calls[0].init.headers as Record<string, string>).Authorization
      ).toBe(`bearer ${REQUEST_TOKEN}`);

      // Request 2: the token exchange.
      expect(calls[1].url).toBe('https://app.osaas.io/api/connect/token');
      const form = new URLSearchParams(String(calls[1].init.body));
      expect(form.get('grant_type')).toBe(
        'urn:ietf:params:oauth:grant-type:token-exchange'
      );
      expect(form.get('subject_token')).toBe(OIDC_TOKEN);
      expect(form.get('subject_token_type')).toBe(
        'urn:ietf:params:oauth:token-type:jwt'
      );

      // The access token alone on stdout, nothing saved, no identity token anywhere.
      expect(stdout).toEqual([ACCESS_TOKEN + '\n']);
      expect(stderr.join('')).not.toContain(ACCESS_TOKEN);
      expect(everything()).not.toContain(OIDC_TOKEN);
      expect(everything()).not.toContain(REQUEST_TOKEN);
      expect(stderr.join('')).toContain('valid for 3599 seconds');
      expect(stderr.join('')).toContain('was not saved');
      expect(nodeFs.writeFileSync).not.toHaveBeenCalled();
    });

    it('--audience and --env change the audience and the exchange host', async () => {
      servers({});
      await run('--env', 'dev', 'login', '--oidc', '--audience', 'my-aud');
      expect(new URL(calls[0].url).searchParams.get('audience')).toBe('my-aud');
      expect(calls[1].url).toBe('https://app.dev.osaas.io/api/connect/token');
    });

    it('the workspace audience is the same literal with --env dev', async () => {
      servers({});
      await run('--env', 'dev', 'login', '--oidc', '--workspace', 'ws1');
      expect(new URL(calls[0].url).searchParams.get('audience')).toBe(
        'https://app.osaas.io/workspaces/ws1'
      );
      expect(calls[1].url).toBe('https://app.dev.osaas.io/api/connect/token');
    });

    it('without --workspace or --audience names both and requests nothing', async () => {
      servers({});
      await run('login', '--oidc');
      expect(process.exitCode).toBe(1);
      expect(stderr.join('')).toContain('--workspace <id>');
      expect(stderr.join('')).toContain('--audience <audience>');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('--audience together with --workspace is refused', async () => {
      servers({});
      await run('login', '--oidc', '--audience', 'a', '--workspace', 'ws1');
      expect(process.exitCode).toBe(1);
      expect(stderr.join('')).toContain('at most one of');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('--save writes the access token to the token file', async () => {
      servers({});
      await run('login', '--oidc', '--save', '--workspace', 'ws1');
      expect(nodeFs.writeFileSync).toHaveBeenCalledWith(
        expect.stringMatching(/\.osc[\\/]token$/),
        ACCESS_TOKEN,
        { mode: 0o600 }
      );
      expect(stderr.join('')).toContain('saved to ~/.osc');
      expect(stderr.join('')).not.toContain(ACCESS_TOKEN);
    });

    it('--json prints the access token fields as one JSON line', async () => {
      servers({});
      await run('--json', 'login', '--oidc', '--workspace', 'ws1');
      expect(JSON.parse(stdout.join(''))).toEqual({
        access_token: ACCESS_TOKEN,
        token_type: 'Bearer',
        expires_in: 3599
      });
      expect(everything()).not.toContain(OIDC_TOKEN);
    });

    it('--token-env wins over GitHub Actions: no request to GitHub', async () => {
      process.env.MY_OIDC = OIDC_TOKEN;
      servers({});
      await run('login', '--oidc', '--token-env', 'MY_OIDC');
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('https://app.osaas.io/api/connect/token');
      expect(stdout).toEqual([ACCESS_TOKEN + '\n']);
    });

    it('explains a GitHub answer without a token and leaks nothing', async () => {
      servers({ github: () => json(200, { nope: true }) });
      await run('login', '--oidc', '--workspace', 'ws1');
      expect(process.exitCode).toBe(1);
      expect(stderr.join('')).toContain('answered without an identity token');
      expect(stdout).toEqual([]);
      expect(everything()).not.toContain(REQUEST_TOKEN);
    });

    it('explains a GitHub HTTP error', async () => {
      servers({ github: () => new Response('denied', { status: 403 }) });
      await run('login', '--oidc', '--workspace', 'ws1');
      expect(process.exitCode).toBe(1);
      expect(stderr.join('')).toContain('answered HTTP 403');
      expect(calls).toHaveLength(1);
    });

    it('redacts the request token from a network error', async () => {
      mockFetch.mockRejectedValue(new TypeError(`boom ${REQUEST_TOKEN}`));
      await run('login', '--oidc', '--workspace', 'ws1');
      expect(process.exitCode).toBe(1);
      expect(stderr.join('')).toContain('Could not reach the GitHub Actions');
      expect(everything()).not.toContain(REQUEST_TOKEN);
    });

    it('refuses a request URL that is not https', async () => {
      process.env.ACTIONS_ID_TOKEN_REQUEST_URL =
        'http://runner.local/idtoken?x=1';
      servers({});
      await run('login', '--oidc', '--workspace', 'ws1');
      expect(process.exitCode).toBe(1);
      expect(stderr.join('')).toContain('must be an https URL');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  it('without a token source explains id-token: write', async () => {
    await run('login', '--oidc');
    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain('permissions: id-token: write');
    expect(stderr.join('')).toContain('--token-file or --token-env');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  describe('other CI providers', () => {
    it('--token-file reads the token and trims it', async () => {
      const file = path.join(
        fs.mkdtempSync(path.join(os.tmpdir(), 'oidc-')),
        'id-token'
      );
      jest.requireActual('fs').writeFileSync(file, OIDC_TOKEN + '\n');
      servers({});
      await run('login', '--oidc', '--token-file', file);
      expect(process.exitCode).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(
        new URLSearchParams(String(calls[0].init.body)).get('subject_token')
      ).toBe(OIDC_TOKEN);
      expect(stdout).toEqual([ACCESS_TOKEN + '\n']);
    });

    it('--token-file of a missing file fails with no request', async () => {
      await run('login', '--oidc', '--token-file', '/nonexistent/token');
      expect(process.exitCode).toBe(1);
      expect(stderr.join('')).toContain('Could not read the identity token');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('--token-env of an unset variable fails with no request', async () => {
      delete process.env.NOT_SET_OIDC;
      await run('login', '--oidc', '--token-env', 'NOT_SET_OIDC');
      expect(process.exitCode).toBe(1);
      expect(stderr.join('')).toContain('NOT_SET_OIDC is not set or is empty');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('--token-file together with --token-env fails with no request', async () => {
      await run('login', '--oidc', '--token-file', 'f', '--token-env', 'E');
      expect(process.exitCode).toBe(1);
      expect(stderr.join('')).toContain('at most one of');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('exchange errors', () => {
    beforeEach(() => {
      process.env.MY_OIDC = OIDC_TOKEN;
    });

    it('explains invalid_grant', async () => {
      servers({
        exchange: () =>
          json(400, {
            error: 'invalid_grant',
            error_description: 'The identity token was not accepted'
          })
      });
      await run('login', '--oidc', '--token-env', 'MY_OIDC');
      expect(process.exitCode).toBe(1);
      expect(stderr.join('')).toContain(
        "invalid_grant: the identity token was not accepted, check the trust's issuer, audience and subject"
      );
      expect(stdout).toEqual([]);
      expect(everything()).not.toContain(OIDC_TOKEN);
    });

    it.each([
      [400, 'invalid_request', 'subject_token is required'],
      [403, 'access_denied', 'tenant suspended'],
      [429, 'rate_limit_exceeded', 'Too many token exchanges, retry later'],
      [
        503,
        'temporarily_unavailable',
        'The service is temporarily unavailable; please retry.'
      ]
    ])('shows %i %s', async (status, error, description) => {
      servers({
        exchange: () => json(status, { error, error_description: description })
      });
      await run('login', '--oidc', '--token-env', 'MY_OIDC');
      expect(process.exitCode).toBe(1);
      expect(stderr.join('')).toContain(`${error}: ${description}`);
      expect(everything()).not.toContain(OIDC_TOKEN);
    });

    it('--json errors go to stderr as JSON', async () => {
      servers({
        exchange: () => json(400, { error: 'invalid_grant' })
      });
      await run('--json', 'login', '--oidc', '--token-env', 'MY_OIDC');
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(stderr.join('')).error).toContain('invalid_grant');
      expect(stdout).toEqual([]);
    });

    it('a server that echoes the identity token in its error text does not reach the output', async () => {
      servers({
        exchange: () =>
          json(400, {
            error: 'invalid_request',
            error_description: `bad token ${OIDC_TOKEN}`
          })
      });
      await run('login', '--oidc', '--token-env', 'MY_OIDC');
      expect(process.exitCode).toBe(1);
      expect(everything()).not.toContain(OIDC_TOKEN);
      expect(stderr.join('')).toContain('[redacted]');
    });

    it('a network failure leaks no token', async () => {
      mockFetch.mockRejectedValue(
        new TypeError(`connect failed ${OIDC_TOKEN}`)
      );
      await run('login', '--oidc', '--token-env', 'MY_OIDC');
      expect(process.exitCode).toBe(1);
      expect(stderr.join('')).toContain('could not reach app.osaas.io');
      expect(everything()).not.toContain(OIDC_TOKEN);
    });
  });

  it('the OIDC-only options without --oidc are refused with no request', async () => {
    await run('login', '--token-env', 'X');
    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain('need --oidc');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('--workspace without --oidc is refused with no request', async () => {
    await run('login', '--workspace', 'ws1');
    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain('need --oidc');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('login-oidc helpers', () => {
  it('redact removes every secret and ignores empty ones', () => {
    expect(redact('a SECRET b SECRET c', ['SECRET', ''])).toBe(
      'a [redacted] b [redacted] c'
    );
  });

  it('workspaceAudience is the audience of a trust of the workspace', () => {
    expect(workspaceAudience('ws1')).toBe(
      'https://app.osaas.io/workspaces/ws1'
    );
  });

  it('loginWithOidc returns the exchange result', async () => {
    global.fetch = (async () =>
      json(200, exchangeOk)) as unknown as typeof fetch;
    try {
      await expect(
        loginWithOidc({ environment: 'prod', tokenEnv: 'T' }, { T: OIDC_TOKEN })
      ).resolves.toEqual(exchangeOk);
    } finally {
      global.fetch = realFetch;
    }
  });
});
