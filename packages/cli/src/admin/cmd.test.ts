import { FetchError } from '@osaas/client-core';
import { Command } from 'commander';
import cmdAdmin from './cmd';
import { getInstancesToRemove, suspendInstanceForTenant } from './instance';
import {
  getDeletionNoticeMap,
  getTenantPlanMap,
  getTenantTokenCounts
} from './money';

jest.mock('./instance', () => ({
  getInstancesToRemove: jest.fn(),
  listInstancesForTenant: jest.fn(),
  removeInstanceForTenant: jest.fn(),
  suspendInstanceForTenant: jest.fn()
}));
jest.mock('./money', () => ({
  getDeletionNoticeMap: jest.fn(),
  getTenantPlanMap: jest.fn(),
  getTenantTokenCounts: jest.fn()
}));

const mockInstances = getInstancesToRemove as jest.Mock;
const mockSuspend = suspendInstanceForTenant as jest.Mock;

async function run() {
  const cli = new Command();
  cli.addCommand(cmdAdmin());
  await cli.parseAsync([
    'node',
    'cli',
    'admin',
    'remove-exceeding-tenant-instances',
    '--apply'
  ]);
}

const NOW = new Date('2027-02-10T03:00:00.000Z');
const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;

/** Marker with notice `noticeDaysAgo` days ago; final warning (if any) sent
 * `warnedHoursAgo` hours ago stating deletion at NOW - `statedAgoHours` h. */
function marker(
  noticeDaysAgo: number,
  warnedHoursAgo?: number,
  statedAgoHours = 0
) {
  return {
    tenantId: 't1',
    deletionNoticeSentAt: new Date(
      NOW.getTime() - noticeDaysAgo * DAY
    ).toISOString(),
    ...(warnedHoursAgo === undefined
      ? {}
      : {
          finalWarningSentAt: new Date(
            NOW.getTime() - warnedHoursAgo * HOUR
          ).toISOString(),
          finalWarningDeletionAt: new Date(
            NOW.getTime() - statedAgoHours * HOUR
          ).toISOString()
        })
  };
}

describe('remove-exceeding-tenant-instances', () => {
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.resetAllMocks();
    process.exitCode = undefined;
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    (getTenantPlanMap as jest.Mock).mockResolvedValue({
      t1: { planType: 'FREE' }
    });
    (getTenantTokenCounts as jest.Mock).mockResolvedValue([
      { tenantId: 't1', remainingTokens: -500 }
    ]);
    mockInstances.mockResolvedValue([{ serviceId: 's', instance: 'i' }]);
    (getDeletionNoticeMap as jest.Mock).mockResolvedValue({});
  });

  afterEach(() => {
    logSpy.mockRestore();
    process.exitCode = undefined;
  });

  const summary = () =>
    logSpy.mock.calls
      .map((c) => String(c[0]))
      .find((l) => /tenants below/.test(l));

  it('suspends on 200', async () => {
    mockSuspend.mockResolvedValue(undefined);
    await run();
    expect(mockSuspend).toHaveBeenCalledTimes(1);
    expect(summary()).toContain('suspended 1 instances, 0 instance failures');
    expect(summary()).toContain(', 0 already suspended');
    expect(process.exitCode).toBeUndefined();
  });

  it('treats 409 already suspended as an idempotent skip', async () => {
    mockSuspend.mockRejectedValue(
      new FetchError({
        message: 'Instance is already suspended',
        httpCode: 409
      })
    );
    await run();
    expect(summary()).toContain('suspended 0 instances, 0 instance failures');
    expect(summary()).toContain(', 1 already suspended');
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    'Instance suspension state could not be verified',
    'Instance is running under a stale suspension record and was not re-suspended'
  ])('treats other 409 reason as failure: %s', async (message) => {
    mockSuspend.mockRejectedValue(new FetchError({ message, httpCode: 409 }));
    await run();
    expect(summary()).toContain('1 instance failures');
    expect(summary()).toContain(', 0 already suspended');
    expect(process.exitCode).toBe(1);
  });

  it('treats 500 as failure', async () => {
    mockSuspend.mockRejectedValue(
      new FetchError({ message: 'boom', httpCode: 500 })
    );
    await run();
    expect(summary()).toContain('1 instance failures');
    expect(process.exitCode).toBe(1);
  });

  it.each(['PERSONAL', 'PROFESSIONAL', 'BUSINESS'])(
    'suspends tenants on the paid plan %s below the threshold once the floor has passed',
    async (planType) => {
      (getTenantPlanMap as jest.Mock).mockResolvedValue({ t1: { planType } });
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(31, 49)
      });
      mockSuspend.mockResolvedValue(undefined);
      jest.useFakeTimers({ now: NOW });
      try {
        await run();
      } finally {
        jest.useRealTimers();
      }
      expect(mockSuspend).toHaveBeenCalledTimes(1);
      expect(summary()).toContain('suspended 1 instances');
    }
  );

  it.each([
    ['ENTERPRISE', { planType: 'ENTERPRISE' }],
    [
      'managed sub-workspace',
      { planType: 'PROFESSIONAL', managedTenant: true }
    ],
    [
      'billing exception',
      { planType: 'BUSINESS', subWorkspaceBillingException: true }
    ],
    ['no plan type', { planType: '' }],
    ['an unknown plan type', { planType: 'FUTURE_PLAN' }]
  ])('does not suspend %s', async (_name, plan) => {
    (getTenantPlanMap as jest.Mock).mockResolvedValue({ t1: plan });
    await run();
    expect(mockSuspend).not.toHaveBeenCalled();
    expect(summary()).toContain('suspended 0 instances');
  });

  it('does not suspend a paid tenant at or above the threshold', async () => {
    (getTenantPlanMap as jest.Mock).mockResolvedValue({
      t1: { planType: 'PERSONAL' }
    });
    (getTenantTokenCounts as jest.Mock).mockResolvedValue([
      { tenantId: 't1', remainingTokens: -200 }
    ]);
    await run();
    expect(mockSuspend).not.toHaveBeenCalled();
  });

  it('does not suspend a tenant that has no plan record', async () => {
    (getTenantPlanMap as jest.Mock).mockResolvedValue({});
    await run();
    expect(mockSuspend).not.toHaveBeenCalled();
  });

  it.each([
    ['managed sub-workspace', { planType: 'FREE', managedTenant: true }],
    [
      'billing exception',
      { planType: 'FREE', subWorkspaceBillingException: true }
    ]
  ])('still suspends a FREE tenant flagged as %s', async (_name, plan) => {
    (getTenantPlanMap as jest.Mock).mockResolvedValue({ t1: plan });
    mockSuspend.mockResolvedValue(undefined);
    await run();
    expect(mockSuspend).toHaveBeenCalledTimes(1);
  });

  describe('paid 30-day deletion floor', () => {
    const paid = () =>
      (getTenantPlanMap as jest.Mock).mockResolvedValue({
        t1: { planType: 'PERSONAL' }
      });

    beforeEach(() => {
      jest.useFakeTimers({ now: NOW });
      paid();
      mockSuspend.mockResolvedValue(undefined);
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    const lines = () => logSpy.mock.calls.map((c) => String(c[0])).join('\n');

    it('waits on day 0 (notice just sent, no final warning)', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(0)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain(
        'waiting for the deletion floor: before-30-days'
      );
      expect(lines()).toContain(
        `earliest due ${new Date(NOW.getTime() + 30 * DAY).toISOString()}`
      );
      expect(summary()).toContain('1 paid waiting for the floor, 0 paid due');
    });

    it('waits on day 29', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(29, 1, -48)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('before-30-days');
    });

    it('waits on day 30 without a final warning', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(30)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('no-final-warning');
    });

    it('waits on day 30 with a final warning younger than 48 hours', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(30, 47, -1)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('final-warning-younger-than-48h');
    });

    it('waits before the time the final warning states', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(31, 49, -2)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('before-stated-time');
    });

    it('waits when the final warning expired (stated time + 7 days passed)', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(45, 24 * 8 + 2, 24 * 7 + 1)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('final-warning-expired');
    });

    it('waits when the final warning predates the notice (not the same notice)', async () => {
      const m = marker(31, 50, 1);
      m.finalWarningSentAt = new Date(
        new Date(m.deletionNoticeSentAt).getTime() - HOUR
      ).toISOString();
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({ t1: m });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('no-final-warning');
    });

    it('suspends when due (30 days, final warning older than 48 hours, stated time reached)', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(31, 49, 0)
      });
      await run();
      expect(mockSuspend).toHaveBeenCalledTimes(1);
      expect(summary()).toContain('0 paid waiting for the floor, 1 paid due');
      expect(lines()).toContain('is due for deletion');
    });

    it('skips a paid tenant whose marker was cleared after a top-up above zero', async () => {
      // Top-up: money-manager cleared the marker, so the list has no entry.
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({});
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('no-notice');
    });

    it('a new fall below the threshold after a clear starts over (new marker needs its own 30 days)', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(1)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('before-30-days');
    });

    it('dry run lists who waits and who is due without suspending', async () => {
      (getTenantPlanMap as jest.Mock).mockResolvedValue({
        t1: { planType: 'PERSONAL' },
        t2: { planType: 'BUSINESS' }
      });
      (getTenantTokenCounts as jest.Mock).mockResolvedValue([
        { tenantId: 't1', remainingTokens: -500 },
        { tenantId: 't2', remainingTokens: -500 }
      ]);
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(5),
        t2: { ...marker(31, 49, 0), tenantId: 't2' }
      });
      const cli = new Command();
      cli.addCommand(cmdAdmin());
      await cli.parseAsync([
        'node',
        'cli',
        'admin',
        'remove-exceeding-tenant-instances'
      ]);
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('Tenant t1 (PERSONAL, -500 tokens) is waiting');
      expect(lines()).toContain('Tenant t2 (BUSINESS) is due for deletion');
      expect(summary()).toContain('1 paid waiting for the floor, 1 paid due');
    });

    it('skips every paid workspace and exits non-zero when the marker read fails', async () => {
      (getDeletionNoticeMap as jest.Mock).mockRejectedValue(new Error('boom'));
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('Failed to read deletion notice markers');
      expect(process.exitCode).toBe(1);
    });

    it('still suspends FREE when the marker read fails', async () => {
      (getTenantPlanMap as jest.Mock).mockResolvedValue({
        t1: { planType: 'FREE' }
      });
      (getDeletionNoticeMap as jest.Mock).mockRejectedValue(new Error('boom'));
      await run();
      expect(mockSuspend).toHaveBeenCalledTimes(1);
      expect(getDeletionNoticeMap).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });

    it('FREE ignores the marker: suspended at once even with none', async () => {
      (getTenantPlanMap as jest.Mock).mockResolvedValue({
        t1: { planType: 'FREE' }
      });
      await run();
      expect(mockSuspend).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['ENTERPRISE', { planType: 'ENTERPRISE' }],
      ['managed', { planType: 'PROFESSIONAL', managedTenant: true }],
      [
        'off-platform billing',
        { planType: 'BUSINESS', subWorkspaceBillingException: true }
      ]
    ])('%s stays untouched and never consults the marker', async (_n, plan) => {
      (getTenantPlanMap as jest.Mock).mockResolvedValue({ t1: plan });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(getDeletionNoticeMap).not.toHaveBeenCalled();
    });
  });

  describe('ever-paid (frozen) FREE 14-day grace period', () => {
    const FROZEN_AT = '2027-01-01T00:00:00.000Z';
    const lines = () => logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    const frozenFree = () => {
      (getTenantPlanMap as jest.Mock).mockResolvedValue({
        t1: { planType: 'FREE' }
      });
      (getTenantTokenCounts as jest.Mock).mockResolvedValue([
        { tenantId: 't1', remainingTokens: -500, frozenAt: FROZEN_AT }
      ]);
    };

    beforeEach(() => {
      jest.useFakeTimers({ now: NOW });
      mockSuspend.mockResolvedValue(undefined);
      frozenFree();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('is not paused when no notice marker exists', async () => {
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('no-notice');
    });

    it('is not paused inside the 14-day window', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(13)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('within-grace-period');
    });

    it('is paused once 14 days have passed since the notice', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(14)
      });
      await run();
      expect(mockSuspend).toHaveBeenCalledTimes(1);
    });

    it('is not paused when the marker is older than frozenAt, even past 14 days (stale-notice)', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(40.5)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('stale-notice');
    });

    it('is paused when the marker is newer than frozenAt and 14 days old', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(14)
      });
      await run();
      expect(mockSuspend).toHaveBeenCalledTimes(1);
    });

    it('is not paused on day 13 with a marker newer than frozenAt', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(13)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('within-grace-period');
    });

    it('is not paused when the marker is unparsable', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: { tenantId: 't1', deletionNoticeSentAt: 'not-a-date' }
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
    });

    it('is not paused when frozenAt is unparsable', async () => {
      (getTenantTokenCounts as jest.Mock).mockResolvedValue([
        { tenantId: 't1', remainingTokens: -500, frozenAt: 'garbage' }
      ]);
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(20)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
    });

    it('never clears or writes the marker', async () => {
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(40.5)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(getDeletionNoticeMap).toHaveBeenCalledTimes(1);
    });

    it('is not paused when the marker read fails, and exits non-zero', async () => {
      (getDeletionNoticeMap as jest.Mock).mockRejectedValue(new Error('boom'));
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('a never-paid FREE tenant (no open frozen episode) is still paused at once', async () => {
      (getTenantTokenCounts as jest.Mock).mockResolvedValue([
        { tenantId: 't1', remainingTokens: -500 }
      ]);
      await run();
      expect(mockSuspend).toHaveBeenCalledTimes(1);
      expect(getDeletionNoticeMap).not.toHaveBeenCalled();
    });

    it('a paid plan keeps the 30-day floor, unaffected by frozenAt or the 14-day rule', async () => {
      (getTenantPlanMap as jest.Mock).mockResolvedValue({
        t1: { planType: 'PERSONAL' }
      });
      (getDeletionNoticeMap as jest.Mock).mockResolvedValue({
        t1: marker(20)
      });
      await run();
      expect(mockSuspend).not.toHaveBeenCalled();
      expect(lines()).toContain('before-30-days');
    });
  });
});
