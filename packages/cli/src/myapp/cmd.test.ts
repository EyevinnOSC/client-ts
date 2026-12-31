const createMyApp = jest.fn();
const getMyApp = jest.fn();

jest.mock('@osaas/client-core', () => ({
  Context: jest.fn(),
  listMyApps: jest.fn(),
  createMyApp,
  getMyApp,
  removeMyApp: jest.fn()
}));

import { cmdMyapp } from './cmd';

const NOTE = 'No managed address because the app name is too long.';

const building = {
  id: 'myapp',
  name: 'myapp',
  type: 'nodejs',
  gitHubUrl: 'https://github.com/org/repo',
  url: '',
  appDns: 'myapp.apps.example.com',
  tenantId: 'tenant',
  buildStatus: 'building'
};
const marker = {
  appDnsUnavailable: { reason: 'name_too_long', maxNameLength: 20 }
};

describe('myapp command', () => {
  let out: string[];
  let errors: string[];

  beforeEach(() => {
    jest.clearAllMocks();
    out = [];
    errors = [];
    jest.spyOn(console, 'log').mockImplementation((m) => {
      out.push(String(m));
    });
    jest.spyOn(console, 'error').mockImplementation((m) => {
      errors.push(String(m));
    });
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  async function run(args: string[]) {
    await cmdMyapp().parseAsync(args, { from: 'user' });
  }

  const create = ['create', 'myapp', 'nodejs', 'https://github.com/org/repo'];

  async function createAndWait() {
    jest.useFakeTimers();
    getMyApp.mockResolvedValue({
      ...building,
      buildStatus: 'running',
      url: 'https://myapp.example.com'
    });
    const done = run(create);
    await jest.advanceTimersByTimeAsync(5000);
    await done;
  }

  test('create says there is no managed address when marked', async () => {
    createMyApp.mockResolvedValue({ ...building, ...marker });

    await run([...create, '--no-wait']);

    expect(out).toContain(NOTE);
    expect(out.join('\n')).not.toContain(building.appDns);
  });

  test('create does not print appDns after waiting when marked', async () => {
    createMyApp.mockResolvedValue({ ...building, ...marker });

    await createAndWait();

    expect(out).toContain(NOTE);
    expect(out.join('\n')).not.toContain(building.appDns);
  });

  test('create output is unchanged without the field', async () => {
    createMyApp.mockResolvedValue(building);

    await createAndWait();

    expect(out).toEqual([
      'App myapp creation started...',
      'App is ready.',
      'URL:    https://myapp.example.com',
      `DNS:    ${building.appDns}`
    ]);
  });

  test('describe leaves out appDns when marked', async () => {
    getMyApp.mockResolvedValue({ ...building, ...marker });

    await run(['describe', 'myapp']);

    expect(JSON.parse(out.join('\n'))).not.toHaveProperty('appDns');
    expect(JSON.parse(out.join('\n'))).toMatchObject(marker);
    expect(errors).toEqual([NOTE]);
  });

  test('describe output is unchanged without the field', async () => {
    getMyApp.mockResolvedValue(building);

    await run(['describe', 'myapp']);

    expect(out).toEqual([JSON.stringify(building, null, 2)]);
    expect(errors).toEqual([]);
  });
});
