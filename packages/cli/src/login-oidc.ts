import { readFileSync } from 'fs';
import { OidcTokenExchangeResult, exchangeOidcToken } from '@osaas/client-core';

/**
 * Keyless login for CI (ADR-0075): read the identity token the CI provider
 * issued to the job and exchange it for a short-lived OSC access token.
 *
 * Neither the identity token nor the access token is written to a log or put
 * into an error message here. The access token is returned to the caller,
 * which prints it on stdout on purpose.
 */

export interface OidcLoginOptions {
  environment: string;
  /** Audience to request from GitHub Actions. Takes this or `workspace`. */
  audience?: string;
  /** Workspace whose audience to request from GitHub Actions */
  workspace?: string;
  /** Read the identity token from this file, or `-` for stdin */
  tokenFile?: string;
  /** Read the identity token from this environment variable */
  tokenEnv?: string;
}

/** Where the identity token comes from, as far as it can be said without the value. */
export type OidcTokenSource = 'file' | 'env' | 'github-actions';

/** An error whose message is safe to print: it holds no token. */
export class OidcLoginError extends Error {}

/**
 * Remove every given secret from a text. Used on the message of any error that
 * did not come from this module, in case a library echoed a request.
 */
export function redact(text: string, secrets: string[]): string {
  return secrets
    .filter((s) => s.length > 0)
    .reduce((out, secret) => out.split(secret).join('[redacted]'), text);
}

/**
 * The audience a trust of the workspace requires. It is the same literal in
 * every environment, so it does not follow `--env`.
 */
export function workspaceAudience(workspaceId: string): string {
  return `https://app.osaas.io/workspaces/${workspaceId}`;
}

function readSecret(source: string): string {
  return readFileSync(source === '-' ? 0 : source, 'utf8').trim();
}

/**
 * Ask the GitHub Actions runner for an identity token. The runner sets
 * ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN only when the
 * job has `permissions: id-token: write`. The request is a GET with
 * `Authorization: bearer <request token>` and the audience as a query
 * parameter; the answer is `{ "value": "<jwt>" }`
 * (https://docs.github.com/en/actions/reference/security/oidc and
 * https://github.com/actions/toolkit/blob/main/packages/core/src/oidc-utils.ts).
 * There is no default audience: without one, nothing is requested.
 */
export async function requestGitHubIdentityToken(
  audience: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    throw new OidcLoginError(
      'No identity token source found. In GitHub Actions, give the job "permissions: id-token: write" so the runner sets ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN. Elsewhere, use --token-file or --token-env.'
    );
  }
  if (!audience) {
    throw new OidcLoginError(
      'No audience to request. Give --workspace <id> with the id of the workspace that holds the trust, or --audience <audience> with the audience of the trust.'
    );
  }
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    throw new OidcLoginError('ACTIONS_ID_TOKEN_REQUEST_URL is not a valid URL');
  }
  if (url.protocol !== 'https:') {
    throw new OidcLoginError(
      'ACTIONS_ID_TOKEN_REQUEST_URL must be an https URL'
    );
  }
  url.searchParams.set('audience', audience);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `bearer ${requestToken}` }
    });
  } catch (err) {
    throw new OidcLoginError(
      `Could not reach the GitHub Actions token endpoint: ${redact(
        err instanceof Error ? err.message : 'unknown error',
        [requestToken]
      )}`
    );
  }
  if (!response.ok) {
    throw new OidcLoginError(
      `The GitHub Actions token endpoint answered HTTP ${response.status}`
    );
  }
  let value: unknown;
  try {
    value = ((await response.json()) as { value?: unknown })?.value;
  } catch {
    value = undefined;
  }
  if (typeof value !== 'string' || value === '') {
    throw new OidcLoginError(
      'The GitHub Actions token endpoint answered without an identity token'
    );
  }
  return value;
}

/** Read the identity token from the chosen source. */
export async function readIdentityToken(
  opts: OidcLoginOptions,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ token: string; source: OidcTokenSource }> {
  if (opts.tokenFile && opts.tokenEnv) {
    throw new OidcLoginError(
      'Give at most one of --token-file and --token-env'
    );
  }
  if (opts.audience !== undefined && opts.workspace !== undefined) {
    throw new OidcLoginError('Give at most one of --audience and --workspace');
  }
  if (opts.tokenFile) {
    let token: string;
    try {
      token = readSecret(opts.tokenFile);
    } catch (err) {
      throw new OidcLoginError(
        `Could not read the identity token from ${
          opts.tokenFile === '-' ? 'stdin' : opts.tokenFile
        }: ${(err as NodeJS.ErrnoException).code ?? 'read error'}`
      );
    }
    if (!token) throw new OidcLoginError('The identity token file is empty');
    return { token, source: 'file' };
  }
  if (opts.tokenEnv) {
    const token = env[opts.tokenEnv]?.trim();
    if (!token) {
      throw new OidcLoginError(
        `The environment variable ${opts.tokenEnv} is not set or is empty`
      );
    }
    return { token, source: 'env' };
  }
  const audience =
    opts.audience ??
    (opts.workspace ? workspaceAudience(opts.workspace) : undefined);
  return {
    token: await requestGitHubIdentityToken(audience, env),
    source: 'github-actions'
  };
}

/**
 * Read the identity token and exchange it. Rejects with an error whose message
 * holds neither token.
 */
export async function loginWithOidc(
  opts: OidcLoginOptions,
  env: NodeJS.ProcessEnv = process.env
): Promise<OidcTokenExchangeResult> {
  const { token } = await readIdentityToken(opts, env);
  try {
    return await exchangeOidcToken({
      subjectToken: token,
      environment: opts.environment
    });
  } catch (err) {
    if (err instanceof Error) {
      err.message = redact(err.message, [token]);
    }
    throw err;
  }
}
