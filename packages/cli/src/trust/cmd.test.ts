import { Command } from 'commander';
import { cmdTrust } from './cmd';
import { confirm } from '../user/util';

jest.mock('../user/util', () => ({
  ...jest.requireActual('../user/util'),
  confirm: jest.fn()
}));

const mockFetch = jest.fn();
const realFetch = global.fetch;
const mockConfirm = confirm as jest.Mock;

const policy = {
  version: 1,
  statements: [{ actions: ['myapps:read'], resources: ['myapps/*'] }]
};
const record = {
  id: 'trust-1',
  tenantId: 'tenant',
  name: 'ci',
  description: 'CI deploy',
  issuer: 'https://token.actions.githubusercontent.com',
  audience: 'https://app.osaas.io',
  subject: 'repo:acme/app:ref:refs/heads/main',
  claimChecks: { environment: 'production' },
  policy,
  policyVersion: 2,
  maxTtlSeconds: 3600,
  status: 'active',
  createdBy: 'user',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z'
};

type Call = {
  url: URL;
  method: string;
  body?: { [key: string]: unknown };
  headers?: Record<string, string>;
};
let calls: Call[];
let stdout: string[];
let consoleOut: string[];
let consoleErr: string[];

const httpError = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });

function route(handler: (c: Call) => unknown) {
  mockFetch.mockImplementation(async (url: URL, init?: RequestInit) => {
    const call: Call = {
      url,
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: init?.headers as Record<string, string>
    };
    calls.push(call);
    const result = handler(call);
    if (result instanceof Response) return result;
    if (result === '') return new Response(null, { status: 204 });
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  });
}

async function run(...args: string[]) {
  const cli = new Command();
  cli.option('--env <environment>', 'Environment', 'prod');
  cli.option('--json', 'json');
  cli.addCommand(cmdTrust());
  await cli.parseAsync(['node', 'cli', '--env', 'dev', ...args]);
}

const createArgs = [
  'trust',
  'create',
  '--name',
  'ci',
  '--description',
  'CI deploy',
  '--issuer',
  'https://token.actions.githubusercontent.com',
  '--audience',
  'https://app.osaas.io',
  '--subject',
  'repo:acme/app:ref:refs/heads/main',
  '--template',
  'deployer'
];

describe('osc trust', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    global.fetch = mockFetch as unknown as typeof fetch;
    mockConfirm.mockReset();
    calls = [];
    stdout = [];
    consoleOut = [];
    consoleErr = [];
    process.exitCode = undefined;
    process.env.OSC_ACCESS_TOKEN = 'fake-pat';
    jest.spyOn(process.stdout, 'write').mockImplementation(((
      chunk: unknown,
      cb?: unknown
    ) => {
      stdout.push(String(chunk));
      if (typeof cb === 'function') cb();
      return true;
    }) as never);
    jest.spyOn(process.stderr, 'write').mockImplementation(((
      chunk: unknown
    ) => {
      consoleErr.push(String(chunk));
      return true;
    }) as never);
    jest
      .spyOn(console, 'log')
      .mockImplementation((...a) => void consoleOut.push(a.join(' ') + '\n'));
    jest
      .spyOn(console, 'error')
      .mockImplementation((...a) => void consoleErr.push(a.join(' ') + '\n'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    global.fetch = realFetch;
    process.exitCode = undefined;
  });

  describe('create', () => {
    it('sends the trust and prints the record', async () => {
      route(() => record);
      await run(...createArgs, '--claim', 'environment=production');
      expect(process.exitCode).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(calls[0].method).toBe('POST');
      expect(calls[0].url.toString()).toBe(
        'https://token.svc.dev.osaas.io/trusts'
      );
      expect(calls[0].headers?.['x-pat-jwt']).toBe('Bearer fake-pat');
      expect(calls[0].body).toEqual({
        name: 'ci',
        description: 'CI deploy',
        issuer: 'https://token.actions.githubusercontent.com',
        audience: 'https://app.osaas.io',
        subject: 'repo:acme/app:ref:refs/heads/main',
        claimChecks: { environment: 'production' },
        template: 'deployer'
      });
      const out = consoleOut.join('');
      expect(out).toContain('Id:             trust-1');
      expect(out).toContain('Claim checks:   environment=production');
    });

    it('--claim is repeatable and splits at the first =', async () => {
      route(() => record);
      await run(
        ...createArgs,
        '--claim',
        'environment=production',
        '--claim',
        'workflow_ref=acme/app/.github/workflows/d.yml@refs/heads/main?a=b'
      );
      expect(calls[0].body?.claimChecks).toEqual({
        environment: 'production',
        workflow_ref: 'acme/app/.github/workflows/d.yml@refs/heads/main?a=b'
      });
    });

    it('sends maxTtlSeconds as a number', async () => {
      route(() => record);
      await run(...createArgs, '--max-ttl-seconds', '600');
      expect(calls[0].body?.maxTtlSeconds).toBe(600);
    });

    it('--json prints the record as one JSON line', async () => {
      route(() => record);
      await run('--json', ...createArgs);
      expect(JSON.parse(stdout.join(''))).toEqual(record);
    });

    it.each([
      ['name', ['--name', 'n']],
      ['description', ['--description', 'd']],
      ['issuer', ['--issuer', 'https://i.example']],
      ['audience', ['--audience', 'a']],
      ['subject', ['--subject', 's']]
    ])('without --%s exits 1 with no request', async (field) => {
      const args: string[] = [];
      for (let i = 2; i < createArgs.length; i += 2) {
        if (createArgs[i] !== `--${field}`) {
          args.push(createArgs[i], createArgs[i + 1]);
        }
      }
      await run('trust', 'create', ...args);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain(`--${field} is required`);
    });

    it('with both --template and --policy exits 1 with no request', async () => {
      await run(...createArgs, '--policy', 'p.json');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('with neither --template nor --policy exits 1 with no request', async () => {
      await run(...createArgs.slice(0, -2));
      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('a malformed --claim exits 1 with no request', async () => {
      await run(...createArgs, '--claim', 'environment');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain('--claim must be key=value');
    });

    it('a non-numeric --max-ttl-seconds exits 1 with no request', async () => {
      await run(...createArgs, '--max-ttl-seconds', '10m');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('an unreadable --policy file exits 1 with no request', async () => {
      await run(...createArgs.slice(0, -2), '--policy', '/nonexistent/p.json');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain('Could not read a JSON policy');
    });

    it('prints the not-enabled message on a 404', async () => {
      route(() => httpError(404, { reason: 'not found' }));
      await run(...createArgs);
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain(
        'OIDC trusts are not enabled in dev yet'
      );
    });

    it.each([
      [
        400,
        { reason: 'invalid_issuer', detail: 'issuer must use https' },
        'invalid_issuer: issuer must use https'
      ],
      [
        400,
        {
          reason: 'invalid_policy',
          detail: 'the full-access template is not allowed for a trust'
        },
        'invalid_policy: the full-access template is not allowed for a trust'
      ],
      [403, { reason: 'owner_or_admin_required' }, 'owner_or_admin_required'],
      [409, { reason: 'duplicate_name' }, 'duplicate_name'],
      [429, { reason: 'trust_quota_reached' }, 'trust_quota_reached'],
      [503, { reason: 'role_lookup_unavailable' }, 'role_lookup_unavailable']
    ])('prints the server reason on a %i', async (status, body, text) => {
      route(() => httpError(status, body));
      await run(...createArgs);
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain(text);
    });
  });

  describe('list', () => {
    it('follows next and prints one tab separated row per trust', async () => {
      route((c) =>
        c.url.searchParams.get('after') === 'trust-1'
          ? {
              items: [{ ...record, id: 'trust-2', name: 'b' }],
              scope: 'tenant'
            }
          : { items: [record], scope: 'tenant', next: 'trust-1' }
      );
      await run('trust', 'list');
      expect(calls).toHaveLength(2);
      expect(calls[0].method).toBe('GET');
      expect(calls[1].url.searchParams.get('after')).toBe('trust-1');
      const rows = consoleOut.join('').trim().split('\n');
      expect(rows).toHaveLength(2);
      expect(rows[0].split('\t')).toEqual([
        'trust-1',
        'ci',
        'active',
        record.issuer,
        record.subject,
        'v2'
      ]);
    });

    it('--json prints all items', async () => {
      route(() => ({ items: [record], scope: 'tenant' }));
      await run('--json', 'trust', 'list');
      expect(JSON.parse(stdout.join(''))).toEqual({
        items: [record],
        scope: 'tenant'
      });
    });

    it('prints the server reason on a 403', async () => {
      route(() => httpError(403, { reason: 'insufficient_scope' }));
      await run('trust', 'list');
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain('insufficient_scope');
    });

    it('shows control characters of a stored value as escapes', async () => {
      route(() => ({
        items: [{ ...record, name: 'a\u001b[31mb' }],
        scope: 'tenant'
      }));
      await run('trust', 'list');
      expect(consoleOut.join('')).not.toContain('\u001b');
      expect(consoleOut.join('')).toContain('\\x1b');
    });
  });

  describe('get', () => {
    it('prints the trust', async () => {
      route(() => record);
      await run('trust', 'get', 'trust-1');
      expect(calls[0].url.toString()).toBe(
        'https://token.svc.dev.osaas.io/trusts/trust-1'
      );
      expect(consoleOut.join('')).toContain('Subject:        repo:acme/app');
    });

    it('prints trust_not_found on a 404', async () => {
      route(() => httpError(404, { reason: 'trust_not_found' }));
      await run('trust', 'get', 'nope');
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain('trust_not_found');
    });

    it('--json errors go to stderr as JSON', async () => {
      route(() => httpError(404, { reason: 'trust_not_found' }));
      await run('--json', 'trust', 'get', 'nope');
      expect(JSON.parse(consoleErr.join(''))).toEqual({
        error: 'trust_not_found'
      });
      expect(stdout).toEqual([]);
    });
  });

  describe('update', () => {
    it('sends only the given fields with PATCH', async () => {
      route(() => ({ ...record, name: 'new' }));
      await run('trust', 'update', 'trust-1', '--name', 'new');
      expect(calls[0].method).toBe('PATCH');
      expect(calls[0].body).toEqual({ name: 'new' });
      expect(consoleOut.join('')).toContain('Name:           new');
    });

    it('--status disabled sends the status', async () => {
      route(() => ({ ...record, status: 'disabled' }));
      await run('trust', 'update', 'trust-1', '--status', 'disabled');
      expect(calls[0].body).toEqual({ status: 'disabled' });
    });

    it('with nothing to change exits 1 with no request', async () => {
      await run('trust', 'update', 'trust-1');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('prints the reason on a 400 invalid_status', async () => {
      route(() => httpError(400, { reason: 'invalid_status' }));
      await run('trust', 'update', 'trust-1', '--status', 'paused');
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain('invalid_status');
    });

    it('prints duplicate_name on a 409 rename', async () => {
      route(() => httpError(409, { reason: 'duplicate_name' }));
      await run('trust', 'update', 'trust-1', '--name', 'taken');
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain('duplicate_name');
    });

    it('--template with --expected-version replaces the policy with PUT', async () => {
      route(() => ({ ...record, policyVersion: 3 }));
      await run(
        'trust',
        'update',
        'trust-1',
        '--template',
        'viewer',
        '--expected-version',
        '2'
      );
      expect(calls[0].method).toBe('PUT');
      expect(calls[0].url.pathname).toBe('/trusts/trust-1/policy');
      expect(calls[0].body).toEqual({ template: 'viewer', expectedVersion: 2 });
      expect(process.exitCode).toBeUndefined();
      expect(consoleOut.join('')).toContain('policy version is now 3');
    });

    it('--template without --expected-version exits 1 with no request', async () => {
      await run('trust', 'update', 'trust-1', '--template', 'viewer');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain('--expected-version is required');
    });

    it('policy together with name exits 1 with no request', async () => {
      await run(
        'trust',
        'update',
        'trust-1',
        '--template',
        'viewer',
        '--expected-version',
        '1',
        '--name',
        'x'
      );
      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('both --template and --policy exit 1 with no request', async () => {
      await run(
        'trust',
        'update',
        'trust-1',
        '--template',
        'viewer',
        '--policy',
        'p.json',
        '--expected-version',
        '1'
      );
      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('explains a 409 policy_version_mismatch', async () => {
      route(() => httpError(409, { reason: 'policy_version_mismatch' }));
      await run(
        'trust',
        'update',
        'trust-1',
        '--template',
        'viewer',
        '--expected-version',
        '1'
      );
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain(
        "Run 'osc trust get trust-1' and retry with the current version"
      );
    });

    it('prints the reason on a 400 invalid_policy', async () => {
      route(() =>
        httpError(400, {
          reason: 'invalid_policy',
          detail: 'a trust policy must not grant tokens:create'
        })
      );
      await run(
        'trust',
        'update',
        'trust-1',
        '--template',
        'viewer',
        '--expected-version',
        '1'
      );
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain(
        'invalid_policy: a trust policy must not grant tokens:create'
      );
    });
  });

  describe('delete', () => {
    it('--yes deletes without asking', async () => {
      route(() => '');
      await run('trust', 'delete', 'trust-1', '--yes');
      expect(mockConfirm).not.toHaveBeenCalled();
      expect(calls[0].method).toBe('DELETE');
      expect(calls[0].headers?.['Content-Type']).toBeUndefined();
      expect(process.exitCode).toBeUndefined();
      expect(consoleOut.join('')).toContain('Deleted trust trust-1');
    });

    it('asks first and deletes on yes', async () => {
      mockConfirm.mockResolvedValue(undefined);
      route(() => '');
      await run('trust', 'delete', 'trust-1');
      expect(mockConfirm).toHaveBeenCalledTimes(1);
      expect(calls).toHaveLength(1);
    });

    it('does not delete when the user aborts', async () => {
      mockConfirm.mockRejectedValue(new Error('aborted by user'));
      await run('trust', 'delete', 'trust-1');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain('aborted by user');
    });

    it('--json prints the deleted id', async () => {
      route(() => '');
      await run('--json', 'trust', 'delete', 'trust-1', '--yes');
      expect(JSON.parse(stdout.join(''))).toEqual({ deleted: 'trust-1' });
    });

    it('prints revocation_unavailable on a 503', async () => {
      route(() => httpError(503, { reason: 'revocation_unavailable' }));
      await run('trust', 'delete', 'trust-1', '--yes');
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain('revocation_unavailable');
    });

    it('prints trust_not_found on a 404', async () => {
      route(() => httpError(404, { reason: 'trust_not_found' }));
      await run('trust', 'delete', 'nope', '--yes');
      expect(process.exitCode).toBe(1);
      expect(consoleErr.join('')).toContain('trust_not_found');
    });
  });
});
