import { readFileSync } from 'fs';
import { Command } from 'commander';
import {
  Context,
  CreateOidcTrustBody,
  FetchError,
  OidcClaimCheckKey,
  OidcTrust,
  OidcTrustPatch,
  TokenPolicy,
  createOidcTrust,
  deleteOidcTrust,
  getOidcTrust,
  listOidcTrusts,
  replaceOidcTrustPolicy,
  updateOidcTrust
} from '@osaas/client-core';
import { confirm } from '../user/util';
import { safeText } from '../token/cmd';

// The `full` template is not offered for a trust (ADR-0075).
const TEMPLATES = 'viewer, deployer, ci-publisher, agent-runner, mcp-readonly';

type Cmd = { optsWithGlobals(): Record<string, unknown> };

function isJson(command: Cmd): boolean {
  return !!command.optsWithGlobals().json;
}

function contextFor(command: Cmd): { ctx: Context; environment: string } {
  const environment = String(command.optsWithGlobals().env || 'prod');
  return { ctx: new Context({ environment }), environment };
}

/** Print an error the way the command's output mode wants it and fail the run. */
function fail(command: Cmd, message: string) {
  if (isJson(command)) {
    process.stderr.write(JSON.stringify({ error: message }) + '\n');
  } else {
    console.error(safeText(message));
  }
  process.exitCode = 1;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function printJson(value: unknown) {
  process.stdout.write(JSON.stringify(value) + '\n');
}

function readPolicy(source: string): TokenPolicy {
  try {
    return JSON.parse(
      readFileSync(source === '-' ? 0 : source, 'utf8')
    ) as TokenPolicy;
  } catch (err) {
    throw new Error(
      `Could not read a JSON policy from ${
        source === '-' ? 'stdin' : source
      }: ${messageOf(err)}`
    );
  }
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/** key=value pairs of --claim, split at the first `=`. */
function parseClaims(
  pairs: string[] | undefined
): Partial<Record<OidcClaimCheckKey, string>> | undefined {
  if (!pairs || pairs.length === 0) return undefined;
  const claims: Record<string, string> = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    if (at < 1 || at === pair.length - 1) {
      throw new Error(`--claim must be key=value, got "${pair}"`);
    }
    claims[pair.slice(0, at)] = pair.slice(at + 1);
  }
  return claims;
}

function parseWholeNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

function describeTrust(trust: OidcTrust): string[] {
  const claims = trust.claimChecks
    ? Object.entries(trust.claimChecks)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')
    : '-';
  return [
    `Id:             ${safeText(trust.id)}`,
    `Name:           ${safeText(trust.name)}`,
    `Description:    ${safeText(trust.description)}`,
    `Status:         ${safeText(trust.status)}`,
    `Issuer:         ${safeText(trust.issuer)}`,
    `Audience:       ${safeText(trust.audience)}`,
    `Subject:        ${safeText(trust.subject)}`,
    `Claim checks:   ${safeText(claims)}`,
    `Max token life: ${safeText(trust.maxTtlSeconds)} seconds`,
    `Policy version: ${safeText(trust.policyVersion)}`,
    `Created:        ${safeText(trust.createdAt)} by ${safeText(
      trust.createdBy
    )}`,
    `Updated:        ${safeText(trust.updatedAt)}`,
    `Policy:         ${safeText(JSON.stringify(trust.policy))}`
  ];
}

function printTrust(command: Cmd, trust: OidcTrust) {
  if (isJson(command)) {
    printJson(trust);
  } else {
    describeTrust(trust).forEach((line) => console.log(line));
  }
}

export function cmdTrust() {
  const trust = new Command('trust').description(
    'Manage OIDC trusts: let a CI job exchange its identity token for a short-lived access token (use osc login --oidc)'
  );

  trust
    .command('create')
    .description(
      `Create an OIDC trust. Identities of --issuer with --audience and a matching --subject may get a short-lived token with the policy of the trust. Policy: a template (${TEMPLATES}) or a policy file.`
    )
    .option('--name <name>', 'Trust name (unique in the workspace)')
    .option('--description <text>', 'What the trust is for')
    .option(
      '--issuer <url>',
      'Exact issuer URL (https), for example https://token.actions.githubusercontent.com'
    )
    .option(
      '--audience <aud>',
      'Audience the identity token must carry: https://app.osaas.io/workspaces/<id>, where <id> is your workspace id, shown in the console URL. This audience URL does not change with --env.'
    )
    .option(
      '--subject <sub>',
      'Subject: exact, or with one * after a prefix, for example repo:acme/app:ref:refs/heads/main'
    )
    .option(
      '--claim <key=value>',
      'Require another claim to equal a value (environment, workflow_ref, job_workflow_ref, repository_owner, repository, ref). Repeatable.',
      collect
    )
    .option('--template <name>', `Template: ${TEMPLATES}`)
    .option('--policy <file|->', 'Policy as a JSON file, or - for stdin')
    .option(
      '--max-ttl-seconds <n>',
      'Longest life of a token minted by the trust, 60 to 3600 (the server default is 3600)'
    )
    .action(async (options, command) => {
      try {
        for (const required of [
          'name',
          'description',
          'issuer',
          'audience',
          'subject'
        ]) {
          if (!options[required]) {
            return fail(command, `--${required} is required`);
          }
        }
        if (!!options.template === !!options.policy) {
          return fail(command, 'Give exactly one of --template and --policy');
        }
        const body: CreateOidcTrustBody = {
          name: options.name,
          description: options.description,
          issuer: options.issuer,
          audience: options.audience,
          subject: options.subject
        };
        const claimChecks = parseClaims(options.claim);
        if (claimChecks) body.claimChecks = claimChecks;
        if (options.template) {
          body.template = options.template;
        } else {
          body.policy = readPolicy(options.policy);
        }
        if (options.maxTtlSeconds !== undefined) {
          const ttl = parseWholeNumber(options.maxTtlSeconds);
          if (ttl === undefined) {
            return fail(command, '--max-ttl-seconds must be a whole number');
          }
          body.maxTtlSeconds = ttl;
        }
        const { ctx, environment } = contextFor(command);
        let created;
        try {
          created = await createOidcTrust(ctx, body);
        } catch (err) {
          if (err instanceof FetchError && err.httpCode === 404) {
            return fail(
              command,
              `OIDC trusts are not enabled in ${environment} yet`
            );
          }
          throw err;
        }
        printTrust(command, created);
      } catch (err) {
        fail(command, messageOf(err));
      }
    });

  trust
    .command('list')
    .description('List the OIDC trusts of the workspace')
    .action(async (_options, command) => {
      try {
        const { ctx } = contextFor(command);
        const items: OidcTrust[] = [];
        let after: string | undefined;
        do {
          const page = await listOidcTrusts(ctx, { after });
          items.push(...page.items);
          after = page.next;
        } while (after);
        if (isJson(command)) {
          printJson({ items, scope: 'tenant' });
          return;
        }
        for (const t of items) {
          console.log(
            [t.id, t.name, t.status, t.issuer, t.subject, `v${t.policyVersion}`]
              .map(safeText)
              .join('\t')
          );
        }
      } catch (err) {
        fail(command, messageOf(err));
      }
    });

  trust
    .command('get')
    .description('Show an OIDC trust')
    .argument('<id>', 'Trust id')
    .action(async (id, _options, command) => {
      try {
        const { ctx } = contextFor(command);
        printTrust(command, await getOidcTrust(ctx, id));
      } catch (err) {
        fail(command, messageOf(err));
      }
    });

  trust
    .command('update')
    .description(
      'Change the name, description or status of a trust (disabling it revokes the tokens it minted), or replace its policy with --policy or --template and --expected-version. Issuer, audience, subject and claim checks cannot change: create a new trust instead.'
    )
    .argument('<id>', 'Trust id')
    .option('--name <name>', 'New name')
    .option('--description <text>', 'New description')
    .option('--status <status>', 'active or disabled')
    .option('--policy <file|->', 'New policy as a JSON file, or - for stdin')
    .option('--template <name>', `New policy from a template: ${TEMPLATES}`)
    .option('--expected-version <n>', 'The policyVersion you are replacing')
    .action(async (id, options, command) => {
      try {
        const wantsPolicy = !!options.policy || !!options.template;
        const patch: OidcTrustPatch = {};
        if (options.name !== undefined) patch.name = options.name;
        if (options.description !== undefined) {
          patch.description = options.description;
        }
        if (options.status !== undefined) patch.status = options.status;
        const wantsPatch = Object.keys(patch).length > 0;
        if (!wantsPolicy && !wantsPatch) {
          return fail(command, 'Nothing to update');
        }
        if (wantsPolicy && wantsPatch) {
          return fail(
            command,
            'Change the policy and the name, description or status in separate commands'
          );
        }
        if (!wantsPolicy) {
          const { ctx } = contextFor(command);
          printTrust(command, await updateOidcTrust(ctx, id, patch));
          return;
        }
        if (!!options.policy === !!options.template) {
          return fail(command, 'Give exactly one of --template and --policy');
        }
        const expectedVersion = parseWholeNumber(options.expectedVersion);
        if (expectedVersion === undefined) {
          return fail(
            command,
            '--expected-version is required and must be a whole number'
          );
        }
        const replacement = options.template
          ? { template: String(options.template) }
          : { policy: readPolicy(options.policy) };
        const { ctx } = contextFor(command);
        try {
          const updated = await replaceOidcTrustPolicy(
            ctx,
            id,
            replacement,
            expectedVersion
          );
          if (isJson(command)) {
            printJson(updated);
          } else {
            console.log(
              `Policy replaced, policy version is now ${updated.policyVersion}. Tokens already minted keep their old policy.`
            );
          }
        } catch (err) {
          if (err instanceof FetchError && err.httpCode === 409) {
            return fail(
              command,
              `The policy changed since version ${expectedVersion}. Run 'osc trust get ${id}' and retry with the current version.`
            );
          }
          throw err;
        }
      } catch (err) {
        fail(command, messageOf(err));
      }
    });

  trust
    .command('delete')
    .description('Delete a trust and revoke the tokens it minted')
    .argument('<id>', 'Trust id')
    .option('--yes', 'Do not ask for confirmation')
    .action(async (id, options, command) => {
      try {
        const { ctx } = contextFor(command);
        if (!options.yes) {
          await confirm(
            `Delete trust ${id}? CI jobs that use it stop working. (yes/no) `
          );
        }
        await deleteOidcTrust(ctx, id);
        if (isJson(command)) {
          printJson({ deleted: id });
        } else {
          console.log(`Deleted trust ${id}`);
        }
      } catch (err) {
        fail(command, messageOf(err));
      }
    });

  return trust;
}
