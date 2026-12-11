import { Command } from 'commander';
import { generatePat } from './token';
import {
  FetchError,
  Log,
  Platform,
  getOrderIdByName,
  getOrderIdByRepositoryUrl,
  remakeOrder,
  waitForOrder
} from '@osaas/client-core';
import {
  assertGithubRepositoryUrl,
  getServiceRepoUrl,
  getSyncForkStatus,
  listOrdersByRepositoryUrl,
  REMAKE_GRACE_MS,
  triggerSyncFork,
  waitForRemakeByRepositoryUrl,
  waitForSyncFork
} from './syncfork';
import {
  getInstancesToRemove,
  listInstancesForTenant,
  removeInstanceForTenant,
  suspendInstanceForTenant
} from './instance';
import { confirm } from '../user/util';
import {
  listSubscriptionsForTenant,
  removeSubscriptionForTenant
} from './subscription';
import {
  DeletionNoticeMarker,
  getDeletionNoticeMap,
  getTenantPlanMap,
  getTenantTokenCounts
} from './money';
import {
  evaluateDeletionGate,
  evaluateFreeEverPaidGate,
  FREE_EVER_PAID_GRACE_DAYS,
  isFrozenFreeWorkspace,
  isPausablePaidPlan,
  isSuspendableByTokenBalance,
  TOKEN_SUSPEND_THRESHOLD
} from './suspend-policy';

const ALREADY_SUSPENDED_REASON = 'Instance is already suspended';

const delay = (ms: number) => new Promise((res) => setTimeout(res, ms));

export default function cmdAdmin() {
  const admin = new Command('admin');
  admin
    .command('gen-pat')
    .description('Generate a personal access token')
    .argument('<tenantId>', 'The tenant ID')
    .argument('<username>', 'The username')
    .action((tenantId, username) => {
      try {
        const pat = generatePat(tenantId, username);
        console.log(pat);
      } catch (err) {
        console.log((err as Error).message);
      }
    });
  admin
    .command('list-instances')
    .description('List all instances for a service and tenant')
    .argument('<tenantId>', 'The tenant ID')
    .argument('<serviceId>', 'The service ID')
    .action(async (tenantId, serviceId, options, command) => {
      try {
        const globalOpts = command.optsWithGlobals();
        const environment = globalOpts?.env || 'prod';
        Log().info(
          `Listing instance for tenant ${tenantId} and service ${serviceId} in ${environment}`
        );
        const instances = await listInstancesForTenant(
          tenantId,
          serviceId,
          environment
        );
        instances.forEach((instance) => console.log(instance));
      } catch (err) {
        console.log((err as Error).message);
      }
    });
  admin
    .command('remove-instance')
    .description('Remove an instance')
    .argument('<tenantId>', 'The Tenant Id')
    .argument('<serviceId>', 'The Service Id')
    .argument('<name>', 'The instance name')
    .action(async (tenantId, serviceId, name, options, command) => {
      try {
        const globalOpts = command.optsWithGlobals();
        const environment = globalOpts?.env || 'prod';
        Log().info(
          `Removing instance ${name} for tenant ${tenantId} and service ${serviceId} in ${environment}`
        );
        await confirm(
          'Are you sure you want to remove this instance? (yes/no) '
        );
        await removeInstanceForTenant(tenantId, serviceId, name, environment);
      } catch (err) {
        console.log((err as Error).message);
      }
    });
  admin
    .command('remove-exceeding-tenant-instances')
    .description(
      'Suspend all instances for tenants below the token balance threshold (-200). Free plan at once, except ever-paid (frozen) Free workspaces, which wait for a recorded notice plus 14 days; self-service paid plans only after the 30-day deletion notice floor and a final warning'
    )
    .option('--apply', 'Actually suspend instances, otherwise just a dry run')
    .action(async (options, command) => {
      try {
        const globalOpts = command.optsWithGlobals();
        const environment = globalOpts?.env || 'prod';
        const tenantPlanMap = await getTenantPlanMap(environment);
        const tokenCounts = await getTenantTokenCounts(environment);
        const tenantsExceeding = tokenCounts.filter(
          (tenant) => tenant.remainingTokens < TOKEN_SUSPEND_THRESHOLD
        );
        // Paid self-service workspaces are deleted only after the 30-day floor
        // (first notice marker + final warning). The marker lives in
        // money-manager. A failed read skips every paid workspace this run.
        const paidBelow = tenantsExceeding.filter(
          (t) =>
            isPausablePaidPlan(tenantPlanMap[t.tenantId]) ||
            isFrozenFreeWorkspace(tenantPlanMap[t.tenantId], t)
        );
        let markers: Record<string, DeletionNoticeMarker> | undefined;
        let markersFailed = false;
        if (paidBelow.length > 0) {
          try {
            markers = await getDeletionNoticeMap(environment);
          } catch (err) {
            markersFailed = true;
            console.log(
              `Failed to read deletion notice markers, skipping all paid workspaces this run: ${
                (err as Error).message
              }`
            );
          }
        }
        const now = new Date();
        let instancesSuspended = 0;
        let instancesFailed = 0;
        let instancesAlreadySuspended = 0;
        let tenantsFailed = 0;
        let paidWaiting = 0;
        let paidDue = 0;
        let freeEverPaidWaiting = 0;
        let freeEverPaidDue = 0;
        const tenantsExceedingCount = tenantsExceeding.length;
        for (const tenant of tenantsExceeding) {
          const plan = tenantPlanMap[tenant.tenantId];
          if (isSuspendableByTokenBalance(plan)) {
            if (isFrozenFreeWorkspace(plan, tenant)) {
              // Ever-paid FREE workspace (open frozen episode): never paused
              // without a recorded notice and 14 days after it. A failed
              // marker read skips it (fail closed).
              if (!markers) continue;
              const freeGate = evaluateFreeEverPaidGate(
                tenant.frozenAt as string,
                markers[tenant.tenantId],
                now
              );
              if (!freeGate.due) {
                freeEverPaidWaiting++;
                console.log(
                  `Tenant ${tenant.tenantId} (FREE, frozen, ${
                    tenant.remainingTokens
                  } tokens) is not paused: ${freeGate.reason}${
                    freeGate.earliestDueAt
                      ? `, earliest due ${freeGate.earliestDueAt.toISOString()}`
                      : ''
                  }`
                );
                continue;
              }
              freeEverPaidDue++;
              console.log(
                `Tenant ${tenant.tenantId} (FREE, frozen) is due for pausing, the ${FREE_EVER_PAID_GRACE_DAYS}-day grace period has passed`
              );
            } else if (isPausablePaidPlan(plan)) {
              if (!markers) continue;
              const gate = evaluateDeletionGate(markers[tenant.tenantId], now);
              if (!gate.due) {
                paidWaiting++;
                console.log(
                  `Tenant ${tenant.tenantId} (${plan.planType}, ${
                    tenant.remainingTokens
                  } tokens) is waiting for the deletion floor: ${gate.reason}${
                    gate.earliestDueAt
                      ? `, earliest due ${gate.earliestDueAt.toISOString()}`
                      : ''
                  }`
                );
                continue;
              }
              paidDue++;
              console.log(
                `Tenant ${tenant.tenantId} (${plan.planType}) is due for deletion, the deletion floor has passed`
              );
            }
            try {
              const instancesToRemove = await getInstancesToRemove(
                tenant.tenantId,
                environment
              );
              if (instancesToRemove.length > 0) {
                console.log(
                  `Tenant ${tenant.tenantId} has a negative or low token balance of ${tenant.remainingTokens} tokens and is on the '${plan.planType}' plan`
                );
                console.log('Suspending all instances for this tenant...');
                for (const item of instancesToRemove) {
                  console.log(` - ${item.serviceId}: ${item.instance}`);
                  if (options.apply) {
                    try {
                      await suspendInstanceForTenant(
                        tenant.tenantId,
                        item.serviceId,
                        item.instance,
                        environment
                      );
                      instancesSuspended++;
                      console.log('Suspended');
                    } catch (err) {
                      if (
                        err instanceof FetchError &&
                        err.httpCode === 409 &&
                        err.message === ALREADY_SUSPENDED_REASON
                      ) {
                        instancesAlreadySuspended++;
                        console.log(
                          `Already suspended ${item.serviceId}: ${item.instance}, skipping`
                        );
                        continue;
                      }
                      instancesFailed++;
                      console.log(
                        `Failed to suspend ${item.serviceId}: ${
                          item.instance
                        } for tenant ${tenant.tenantId}: ${
                          (err as Error).message
                        }`
                      );
                      continue;
                    }
                  }
                }
              }
            } catch (err) {
              tenantsFailed++;
              console.log(
                `Failed to process tenant ${tenant.tenantId}: ${
                  (err as Error).message
                }`
              );
            }
          }
        }
        console.log(
          `${tenantsExceedingCount} / ${
            Object.keys(tenantPlanMap).length
          } tenants below threshold, suspended ${instancesSuspended} instances, ${instancesFailed} instance failures, ${tenantsFailed} tenant failures, ${instancesAlreadySuspended} already suspended, ${paidWaiting} paid waiting for the floor, ${paidDue} paid due, ${freeEverPaidWaiting} frozen FREE waiting for notice or grace period, ${freeEverPaidDue} frozen FREE due`
        );
        if (instancesFailed > 0 || tenantsFailed > 0 || markersFailed) {
          process.exitCode = 1;
        }
      } catch (err) {
        console.log((err as Error).message);
      }
    });
  admin
    .command('remove-all-instances')
    .argument('<tenantId>', 'The Tenant Id')
    .action(async (tenantId, options, command) => {
      try {
        const globalOpts = command.optsWithGlobals();
        const environment = globalOpts?.env || 'prod';
        const instancesToRemove = await getInstancesToRemove(
          tenantId,
          environment
        );
        if (instancesToRemove.length === 0) {
          Log().info(
            `No instances found for tenant ${tenantId} in ${environment}`
          );
          console.log('Tenant has no instances');
          return;
        }
        instancesToRemove.map((item) =>
          console.log(` - ${item.serviceId}: ${item.instance}`)
        );
        await confirm(
          'Are you really sure you want to remove all above instances for tenant ' +
            `${tenantId} in ${environment}? (yes/no) `
        );
        let instancesRemoved = 0;
        let instancesFailed = 0;
        for (const item of instancesToRemove) {
          try {
            await removeInstanceForTenant(
              tenantId,
              item.serviceId,
              item.instance,
              environment
            );
            instancesRemoved++;
          } catch (innerErr) {
            instancesFailed++;
            console.error(
              `Failed to remove ${item.serviceId}/${item.instance}: ${
                (innerErr as Error).message
              }`
            );
          }
        }
        console.log(
          `Removed ${instancesRemoved} instances, ${instancesFailed} failed`
        );
        if (instancesFailed > 0) {
          process.exitCode = 1;
        }
      } catch (err) {
        console.log((err as Error).message);
      }
    });
  admin
    .command('list-subscriptions')
    .description('List all subscriptions for a tenant')
    .argument('<tenantId>', 'The tenant ID')
    .action(async (tenantId, options, command) => {
      try {
        const globalOpts = command.optsWithGlobals();
        const environment = globalOpts?.env || 'prod';
        Log().info(
          `Listing subscriptions for tenant ${tenantId} in ${environment}`
        );
        const subscriptions = await listSubscriptionsForTenant(
          tenantId,
          environment
        );
        subscriptions.forEach((subscription) => console.log(subscription));
      } catch (err) {
        console.log((err as Error).message);
      }
    });
  admin
    .command('remove-subscription')
    .description('Remove a subscription for a tenant')
    .argument('<tenantId>', 'The Tenant Id')
    .argument('<serviceId>', 'The Service Id')
    .action(async (tenantId, serviceId, options, command) => {
      try {
        const globalOpts = command.optsWithGlobals();
        const environment = globalOpts?.env || 'prod';
        Log().info(
          `Removing ${serviceId} subscription for tenant ${tenantId} in ${environment}`
        );
        const subscriptions = await listSubscriptionsForTenant(
          tenantId,
          environment
        );
        if (subscriptions.includes(serviceId)) {
          await confirm(
            `Are you sure you want to remove the subscription for service ${serviceId}? (yes/no) `
          );
          await removeSubscriptionForTenant(tenantId, serviceId, environment);
        }
      } catch (err) {
        console.log((err as Error).message);
      }
    });
  admin
    .command('remake-order')
    .description('Remake an order')
    .option('-y, --yes', 'Skip confirmation')
    .option('-w, --wait', 'Wait for the order to complete')
    .argument('<orderName>', 'The name of the order to remake')
    .action(async (orderName, options, command) => {
      try {
        const globalOpts = command.optsWithGlobals();
        const environment = globalOpts?.env || 'prod';
        const platform = new Platform({ environment });

        Log().info(`Remaking order ${orderName} in ${environment}`);
        const orderId = await getOrderIdByName(platform, orderName);
        if (orderId) {
          if (!options.yes) {
            await confirm(
              `Are you sure you want to remake the order '${orderName}'? (yes/no) `
            );
          }
          const newOrderId = await remakeOrder(platform, orderId);
          if (newOrderId) {
            if (options.wait) {
              Log().info(`Waiting for order ${orderName} to complete...`);
              await waitForOrder(platform, newOrderId);
              Log().info(`Order ${orderName} has been remade successfully`);
            }
          } else {
            Log().error(`Failed to remake order ${orderName}`);
          }
        } else {
          Log().info(`Order ${orderName} not found`);
        }
      } catch (err) {
        console.log((err as Error).message);
      }
    });
  admin
    .command('sync-fork')
    .description('Trigger a fork sync for an OSC service')
    .option('-w, --wait', 'Wait for sync fork and remake to complete')
    .option(
      '--repository-url <url>',
      'GitHub repository URL (https://github.com/<owner>/<repo>) to sync instead of a service ID. Skips the catalog lookup and works with the dedicated sync-fork API key. With --wait the remake is followed by polling the order list for the repository'
    )
    .argument('[serviceId]', 'The OSC service ID (e.g. eyevinn-web-runner)')
    .action(async (serviceId, options, command) => {
      const byUrl = options.repositoryUrl !== undefined;
      // On the --repository-url path every failure exits non-zero
      const fail = () => {
        if (byUrl) {
          process.exitCode = 1;
        }
      };
      if (byUrl && serviceId) {
        console.error(
          'Specify either <serviceId> or --repository-url, not both'
        );
        process.exitCode = 1;
        return;
      }
      if (!byUrl && !serviceId) {
        console.error('Either <serviceId> or --repository-url is required');
        process.exitCode = 1;
        return;
      }
      if (byUrl) {
        try {
          assertGithubRepositoryUrl(options.repositoryUrl);
        } catch (err) {
          console.error((err as Error).message);
          process.exitCode = 1;
          return;
        }
      }
      try {
        const globalOpts = command.optsWithGlobals();
        const environment = globalOpts?.env || 'prod';
        const platform = new Platform({ environment });

        let repoUrl: string;
        if (byUrl) {
          repoUrl = options.repositoryUrl;
        } else {
          Log().info(
            `Looking up repository URL for service ${serviceId} in ${environment}`
          );
          repoUrl = await getServiceRepoUrl(
            serviceId,
            environment,
            platform.getApiKey()
          );
        }
        Log().info(`Repository URL: ${repoUrl}`);

        // Snapshot existing orders so the wait does not accept a stale one
        const ordersBefore =
          byUrl && options.wait
            ? await listOrdersByRepositoryUrl(repoUrl, platform)
            : [];

        Log().info(`Triggering sync fork for ${repoUrl}`);
        const jobId = await triggerSyncFork(repoUrl, platform);
        Log().info(`Sync fork job started: ${jobId}`);
        console.log(`Sync fork job started (jobId: ${jobId})`);

        const status = await getSyncForkStatus(repoUrl, platform);
        if (status) {
          console.log(`Sync fork status: ${status.status}`);
          if (status.status === 'failed' && status.error) {
            console.log(
              `Sync fork failed: [${status.error.type}] ${status.error.message}`
            );
            if (status.error.conflictFiles?.length) {
              console.log(
                `Conflict files: ${status.error.conflictFiles.join(', ')}`
              );
            }
            fail();
            return;
          }
        }

        if (options.wait) {
          Log().info('Waiting for sync fork to complete...');
          const finalSyncStatus = await waitForSyncFork(repoUrl, platform);
          if (finalSyncStatus?.status === 'failed') {
            console.log(`Sync fork status: ${finalSyncStatus.status}`);
            if (finalSyncStatus.error) {
              console.log(
                `Sync fork failed: [${finalSyncStatus.error.type}] ${finalSyncStatus.error.message}`
              );
              if (finalSyncStatus.error.conflictFiles?.length) {
                console.log(
                  `Conflict files: ${finalSyncStatus.error.conflictFiles.join(
                    ', '
                  )}`
                );
              }
            }
            fail();
            return;
          }

          if (byUrl) {
            const result = await waitForRemakeByRepositoryUrl(
              repoUrl,
              platform,
              ordersBefore
            );
            if (result.outcome === 'done') {
              Log().info(
                `Sync fork and remake for ${repoUrl} completed successfully`
              );
            } else if (result.outcome === 'failed') {
              console.error(
                `Remake order ${result.orderId} for ${repoUrl} ended in phase ${result.phase}`
              );
              process.exitCode = 1;
            } else {
              console.log(
                `Sync fork succeeded; no remake order appeared within ${
                  REMAKE_GRACE_MS / 1000
                }s (fork was likely already up to date)`
              );
            }
            return;
          }

          const maxAttempts = 24;
          const pollIntervalMs = 5000;
          let orderId: string | undefined;
          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            orderId = await getOrderIdByRepositoryUrl(platform, repoUrl);
            if (orderId) {
              break;
            }
            await delay(pollIntervalMs);
          }

          if (!orderId) {
            Log().error(
              `No remake order found for ${repoUrl} after waiting ${
                (maxAttempts * pollIntervalMs) / 1000
              }s — it may not have started yet; check with 'osc admin remake-order' once it appears`
            );
            return;
          }

          Log().info('Waiting for remake to complete...');
          await waitForOrder(platform, orderId);
          Log().info(
            `Sync fork and remake for ${serviceId} completed successfully`
          );
        }
      } catch (err) {
        console.log((err as Error).message);
        fail();
      }
    });
  return admin;
}
