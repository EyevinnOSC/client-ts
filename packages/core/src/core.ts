import { Context, Service } from './context';
import { randomBytes } from 'crypto';
import { InvalidName, PasswordRequired, UnauthorizedError } from './errors';
import { FetchError, createFetch } from './fetch';
import { Log } from './log';

export async function getService(context: Context, serviceId: string) {
  const serviceUrl = new URL(
    `https://catalog.svc.${context.getPlatformEnvironment()}.osaas.io/mysubscriptions`
  );
  const services = await createFetch<Service[]>(serviceUrl, {
    method: 'GET',
    headers: {
      'x-pat-jwt': `Bearer ${context.getPersonalAccessToken()}`,
      'Content-Type': 'application/json'
    }
  });
  const service = services.find((svc) => svc.serviceId === serviceId);
  if (!service) {
    throw new Error(`Service ${serviceId} not found in your subscriptions`);
  }
  return service;
}

async function getInstanceLink(
  context: Context,
  token: string,
  serviceId: string,
  name: string,
  linkRel: string
) {
  // Not getInstance: a failed read must not be reported as "not found"
  const instance = await readInstance(
    await getService(context, serviceId),
    name,
    token
  );
  if (!instance) {
    throw new Error(`Instance ${name} of service ${serviceId} not found`);
  }
  const link = instance._links ? instance._links[linkRel] : undefined;
  const service = await getService(context, serviceId);
  const serviceApiUrl = new URL(service.apiUrl);
  if (!link) {
    // Handle backwards compatibility for old instances
    if (linkRel === 'ports') {
      return new URL('https://' + serviceApiUrl.host + '/ports/' + name);
    } else if (linkRel === 'logs') {
      return new URL('https://' + serviceApiUrl.host + '/logs/' + name);
    } else if (linkRel === 'health') {
      return new URL('https://' + serviceApiUrl.host + '/health/' + name);
    }
  } else if (link.href) {
    return new URL('https://' + serviceApiUrl.host + link.href);
  }
  throw new Error(
    `Link ${linkRel} not found for instance ${name} of service ${serviceId}`
  );
}

export const isValidInstanceName = (name: string) => {
  return /^[a-z0-9]+$/.test(name);
};

export type Port = {
  externalIp: string;
  externalPort: number;
  internalPort: number;
};

const VALKEY_SERVICE_ID = 'valkey-io-valkey';

/**
 * @typedef ServiceInstance
 * @type object
 * @property {string} name - Service instance name
 * @property {string} url - Service instance URL
 * @property ... - Service specific properties
 */

/**
 * Create a new instance of a service in Open Source Cloud
 * @memberof module:@osaas/client-core
 * @param {Context} context - Open Source Cloud configuration context
 * @param {string} serviceId - Service identifier. The service identifier is {github-organization}-{github-repo}
 * @param {string} token - Service access token
 * @param {object} body - Service instance options. The options are service specific
 * @returns {ServiceInstance} - Service instance
 * @example
 * import { Context, createInstance } from '@osaas/client-core';
 *
 * const ctx = new Context();
 * const sat = await ctx.getServiceAccessToken('eyevinn-test-adserver');
 * const instance = await createInstance(ctx, 'eyevinn-test-adserver', sat, { name: 'my-instance' });
 * console.log(instance.url);
 */
export async function createInstance(
  context: Context,
  serviceId: string,
  token: string,
  body: any
): Promise<any> {
  if (!isValidInstanceName(body.name)) {
    throw new InvalidName(body.name);
  }
  if (
    serviceId === VALKEY_SERVICE_ID &&
    (typeof body.Password !== 'string' || body.Password.trim() === '')
  ) {
    throw new PasswordRequired(serviceId);
  }
  const service = await getService(context, serviceId);
  const instanceUrl = new URL(service.apiUrl);

  const instance = await createFetch<any>(instanceUrl, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'x-jwt': `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  });
  return instance;
}

/**
 * Distinguishes a successful deletion from an instance that was already absent.
 * Callers that do not inspect the return value are unaffected by the type change.
 */
export type RemoveInstanceResult = 'success' | 'alreadyAbsent';

/**
 * Remove an instance of a service in Open Source Cloud
 * @memberof module:@osaas/client-core
 * @param {Context} context - Open Source Cloud configuration context
 * @param {string} serviceId - The service identifier
 * @param {string} name - The name of the service instance to remove
 * @param {string} token - Service access token
 * @returns {RemoveInstanceResult} - 'success' if the instance was deleted, 'alreadyAbsent' if it did not exist
 * @example
 * import { Context, removeInstance } from '@osaas/client-core';
 * const ctx = new Context();
 * const sat = await ctx.getServiceAccessToken('eyevinn-test-adserver');
 * const result = await removeInstance(ctx, 'eyevinn-test-adserver', 'my-instance', sat);
 * // result === 'success' | 'alreadyAbsent'
 */
export async function removeInstance(
  context: Context,
  serviceId: string,
  name: string,
  token: string
): Promise<RemoveInstanceResult> {
  const service = await getService(context, serviceId);
  const instanceUrl = new URL(service.apiUrl + '/' + name);

  try {
    await createFetch<any>(instanceUrl, {
      method: 'DELETE',
      headers: {
        'x-jwt': `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    });
    return 'success';
  } catch (err) {
    if (err instanceof FetchError && err.httpCode === 404) {
      return 'alreadyAbsent';
    }
    throw err;
  }
}

/**
 * Read an instance. Returns undefined only when the platform answers 404, any
 * other failure is thrown.
 */
async function readInstance(service: Service, name: string, token: string) {
  const instanceUrl = new URL(service.apiUrl + '/' + name);

  try {
    return await createFetch<any>(instanceUrl, {
      method: 'GET',
      headers: {
        'x-jwt': `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    });
  } catch (err) {
    Log().debug(err);
    if (err instanceof FetchError && err.httpCode === 401) {
      throw new UnauthorizedError();
    } else if (err instanceof FetchError && err.httpCode === 404) {
      return undefined;
    }
    throw err;
  }
}

/**
 * Retrieve an instance of a service in Open Source Cloud
 * @memberof module:@osaas/client-core
 * @param {Context} context - Open Source Cloud configuration context
 * @param {string} serviceId - The service identifier
 * @param {string} name - The name of the service instance to remove
 * @param {string} token - Service access token
 * @returns {ServiceInstance} - Service instance
 */
export async function getInstance(
  context: Context,
  serviceId: string,
  name: string,
  token: string
) {
  const service = await getService(context, serviceId);
  try {
    return await readInstance(service, name, token);
  } catch (err) {
    // getInstance has always returned undefined when the read fails
    if (err instanceof UnauthorizedError) throw err;
    return undefined;
  }
}

/**
 * List all instances of a service in Open Source Cloud
 * @memberof module:@osaas/client-core
 * @param {Context} context - Open Source Cloud configuration context
 * @param {string} serviceId - The service identifier
 * @param {string} token - Service access token
 * @returns {Array.<ServiceInstance>} - List of instances
 */
export async function listInstances(
  context: Context,
  serviceId: string,
  token: string
) {
  const service = await getService(context, serviceId);
  const instanceUrl = new URL(service.apiUrl);

  return await createFetch<any>(instanceUrl, {
    method: 'GET',
    headers: {
      'x-jwt': `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  });
}

/**
 * List all extra TCP ports routed to an instance in Open Source Cloud
 * @memberof module:@osaas/client-core
 * @param {Context} context - Open Source Cloud configuration context
 * @param {string} serviceId - The service identifier
 * @param {string} name - The name of the service instance
 * @param {string} token - Service access token
 * @returns {Array.<Port>} - List of ports
 */
export async function getPortsForInstance(
  context: Context,
  serviceId: string,
  name: string,
  token: string
): Promise<Port[]> {
  const portsUrl = await getInstanceLink(
    context,
    token,
    serviceId,
    name,
    'ports'
  );

  return await createFetch<Port[]>(portsUrl, {
    method: 'GET',
    headers: {
      'x-jwt': `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  });
}

/**
 * Get logs for an instance of a service in Open Source Cloud
 * @memberof module:@osaas/client-core
 * @param {Context} context - Open Source Cloud configuration context
 * @param {string} serviceId - The service identifier
 * @param {string} name - The name of the service instance
 * @param {string} token - Service access token
 * @returns {string | string[]} - Log rows
 */
export async function getLogsForInstance(
  context: Context,
  serviceId: string,
  name: string,
  token: string
): Promise<string | string[]> {
  const logsUrl = await getInstanceLink(
    context,
    token,
    serviceId,
    name,
    'logs'
  );

  return await createFetch<string | string[]>(logsUrl, {
    method: 'GET',
    headers: {
      'x-jwt': `Bearer ${token}`
    }
  });
}

export async function getInstanceHealth(
  context: Context,
  serviceId: string,
  name: string,
  token: string
) {
  const healthUrl = await getInstanceLink(
    context,
    token,
    serviceId,
    name,
    'health'
  );

  const { status } = await createFetch<{ status: string }>(healthUrl, {
    method: 'GET',
    headers: {
      'x-jwt': `Bearer ${token}`
    }
  });
  return status;
}

/**
 * Restart an instance of a service in Open Source Cloud
 * @memberof module:@osaas/client-core
 * @param {Context} context - Open Source Cloud configuration context
 * @param {string} serviceId - The service identifier
 * @param {string} name - The name of the service instance
 * @param {string} token - Service access token
 */

export async function restartInstance(
  context: Context,
  serviceId: string,
  name: string,
  token: string
) {
  const restartUrl = await getInstanceLink(
    context,
    token,
    serviceId,
    name,
    'restart'
  );
  await createFetch(restartUrl, {
    method: 'POST',
    headers: {
      'x-jwt': `Bearer ${token}`
    }
  });
}

/**
 * Update an instance of a service in Open Source Cloud
 * @memberof module:@osaas/client-core
 * @param {Context} context - Open Source Cloud configuration context
 * @param {string} serviceId - The service identifier
 * @param {string} name - The name of the service instance
 * @param {string} token - Service access token
 * @param {Record<string, string>} body - Fields to update on the instance
 * @returns {Promise<T>} - Updated instance
 */
export async function updateInstance<T>(
  context: Context,
  serviceId: string,
  name: string,
  token: string,
  body: Record<string, string>
): Promise<T> {
  const updateUrl = await getInstanceLink(
    context,
    token,
    serviceId,
    name,
    'self'
  );
  return createFetch<T>(updateUrl, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      'x-jwt': `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });
}

/**
 * Get scaling information for an instance of a service in Open Source Cloud
 * @memberof module:@osaas/client-core
 * @param {Context} context - Open Source Cloud configuration context
 * @param {string} serviceId - The service identifier
 * @param {string} name - The name of the service instance
 * @param {string} token - Service access token
 * @returns {Object} - Scaling information with actualReplicas and desiredReplicas
 */
export async function getInstanceScaling(
  context: Context,
  serviceId: string,
  name: string,
  token: string
): Promise<{ actualReplicas: number; desiredReplicas: number }> {
  try {
    const scaleUrl = await getInstanceLink(
      context,
      token,
      serviceId,
      name,
      'scale'
    );
    return await createFetch<{
      actualReplicas: number;
      desiredReplicas: number;
    }>(scaleUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    });
  } catch (err) {
    Log().debug(err);
    throw new Error(
      `Instance ${name} of service ${serviceId} does not support scaling`
    );
  }
}

/**
 * Scale the number of replicas for an instance of a service in Open Source Cloud
 * @memberof module:@osaas/client-core
 * @param {Context} context - Open Source Cloud configuration context
 * @param {string} serviceId - The service identifier
 * @param {string} name - The name of the service instance
 * @param {number} replicas - Desired number of replicas
 * @param {string} token - Service access token
 */
export async function scaleInstanceReplicas(
  context: Context,
  serviceId: string,
  name: string,
  replicas: number,
  token: string
) {
  try {
    const scaleUrl = await getInstanceLink(
      context,
      token,
      serviceId,
      name,
      'scale'
    );
    await createFetch(scaleUrl, {
      method: 'PUT',
      body: JSON.stringify({ desiredReplicas: replicas }),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    });
  } catch (err) {
    Log().debug(err);
    throw new Error(
      `Instance ${name} of service ${serviceId} could not be scaled`
    );
  }
}

export interface InternalEndpointInfo {
  serviceDns: string;
  ports: Array<{ name: string; port: number; protocol: string }>;
  publicAccess: boolean;
}

/**
 * Get internal endpoint information for an instance of a service in Open Source Cloud
 * @memberof module:@osaas/client-core
 * @param {Context} context - Open Source Cloud configuration context
 * @param {string} serviceId - The service identifier
 * @param {string} name - The name of the service instance
 * @param {string} token - Service access token
 * @returns {InternalEndpointInfo} - Internal endpoint info including serviceDns, ports, and publicAccess
 */
export async function getInternalEndpoint(
  context: Context,
  serviceId: string,
  name: string,
  token: string
): Promise<InternalEndpointInfo> {
  const endpointUrl = await getInstanceLink(
    context,
    token,
    serviceId,
    name,
    'internalEndpoint'
  );

  return await createFetch<InternalEndpointInfo>(endpointUrl, {
    method: 'GET',
    headers: {
      'x-jwt': `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  });
}

export function instanceValue(
  instance: { [key: string]: string },
  key: string
) {
  return instance[key].match(/^{{secrets}}/) ? '***' : instance[key];
}

export function valueOrSecret(value: string) {
  return value.match(/^{{secrets}}/) ? '***' : value;
}

export {
  WaitForInstanceReadyOptions,
  waitForInstanceReady
} from './waitForInstanceReady';

export async function saveSecret(
  serviceId: string,
  name: string,
  value: string,
  ctx: Context
) {
  const secretsUrl = new URL(
    `/mysecrets/${serviceId}`,
    `https://deploy.svc.${ctx.getEnvironment()}.osaas.io`
  );
  await createFetch(secretsUrl, {
    method: 'POST',
    body: JSON.stringify({
      secretName: name,
      secretData: value
    }),
    headers: {
      'x-pat-jwt': `Bearer ${ctx.getPersonalAccessToken()}`,
      'Content-Type': 'application/json'
    }
  });
}

/**
 * List all secrets for a service in Open Source Cloud.
 * Returns metadata only — secret values are write-only by design and are never
 * returned by the API.
 * @memberof module:@osaas/client-core
 * @param {string} serviceId - The service identifier
 * @param {Context} ctx - Open Source Cloud configuration context
 * @returns {Promise<Array<{serviceId: string, secretName: string}>>} - List of secret metadata
 */
export async function listSecrets(
  serviceId: string,
  ctx: Context
): Promise<{ serviceId: string; secretName: string }[]> {
  const secretsUrl = new URL(
    `/mysecrets/${serviceId}`,
    `https://deploy.svc.${ctx.getEnvironment()}.osaas.io`
  );
  return await createFetch<{ serviceId: string; secretName: string }[]>(
    secretsUrl,
    {
      method: 'GET',
      headers: {
        'x-pat-jwt': `Bearer ${ctx.getPersonalAccessToken()}`,
        'Content-Type': 'application/json'
      }
    }
  );
}

/**
 * Look up a single secret by name for a service in Open Source Cloud.
 * Returns metadata only — secret values are write-only by design and are never
 * returned by the API. Returns undefined if the secret does not exist.
 *
 * Note: implemented client-side via listSecrets + .find() because no
 * single-secret GET endpoint exists on the backend.
 * @memberof module:@osaas/client-core
 * @param {string} serviceId - The service identifier
 * @param {string} secretName - The secret name to look up
 * @param {Context} ctx - Open Source Cloud configuration context
 * @returns {Promise<{serviceId: string, secretName: string} | undefined>} - Secret metadata or undefined
 */
export async function getSecret(
  serviceId: string,
  secretName: string,
  ctx: Context
): Promise<{ serviceId: string; secretName: string } | undefined> {
  const secrets = await listSecrets(serviceId, ctx);
  return secrets.find((s) => s.secretName === secretName);
}

/**
 * Update (upsert) a secret for a service in Open Source Cloud via PUT.
 * Use saveSecret for initial creation (POST). updateSecret uses PUT and
 * will overwrite an existing secret of the same name.
 * @memberof module:@osaas/client-core
 * @param {string} serviceId - The service identifier
 * @param {string} secretName - The secret name
 * @param {string} value - The secret value
 * @param {Context} ctx - Open Source Cloud configuration context
 */
export async function updateSecret(
  serviceId: string,
  secretName: string,
  value: string,
  ctx: Context
): Promise<void> {
  const secretUrl = new URL(
    `/mysecrets/${serviceId}/${secretName}`,
    `https://deploy.svc.${ctx.getEnvironment()}.osaas.io`
  );
  await createFetch(secretUrl, {
    method: 'PUT',
    body: JSON.stringify({ secretData: value }),
    headers: {
      'x-pat-jwt': `Bearer ${ctx.getPersonalAccessToken()}`,
      'Content-Type': 'application/json'
    }
  });
}

/**
 * Delete a secret for a service in Open Source Cloud.
 * @memberof module:@osaas/client-core
 * @param {string} serviceId - The service identifier
 * @param {string} secretName - The secret name to delete
 * @param {Context} ctx - Open Source Cloud configuration context
 */
export async function deleteSecret(
  serviceId: string,
  secretName: string,
  ctx: Context
): Promise<void> {
  const secretUrl = new URL(
    `/mysecrets/${serviceId}/${secretName}`,
    `https://deploy.svc.${ctx.getEnvironment()}.osaas.io`
  );
  await createFetch(secretUrl, {
    method: 'DELETE',
    headers: {
      'x-pat-jwt': `Bearer ${ctx.getPersonalAccessToken()}`,
      'Content-Type': 'application/json'
    }
  });
}

export type GeneratedValkeyPassword = {
  /** The generated password. Never print or log this value. */
  password: string;
  /** Name of the secret (service id valkey-io-valkey) that holds the password */
  secretName: string;
  /** Value to pass as the Password parameter when creating the instance */
  secretRef: string;
};

/**
 * Generate a random password for a new Valkey instance and store it as a
 * secret for the valkey-io-valkey service. The secret is named after the
 * instance. Pass `secretRef` as the `Password` parameter to `createInstance`.
 * @memberof module:@osaas/client-core
 * @param {Context} ctx - Open Source Cloud configuration context
 * @param {string} name - Name of the Valkey instance
 * @returns {GeneratedValkeyPassword} - The password, secret name and secret reference
 */
export async function createValkeyPasswordSecret(
  ctx: Context,
  name: string
): Promise<GeneratedValkeyPassword> {
  const password = randomBytes(32).toString('base64');
  await saveSecret(VALKEY_SERVICE_ID, name, password, ctx);
  return { password, secretName: name, secretRef: `{{secrets.${name}}}` };
}

/**
 * Build a redis URL including the (URL-encoded) password
 * @memberof module:@osaas/client-core
 */
export function buildRedisUrl(
  host: string,
  port: number | string,
  password: string
): string {
  return `redis://:${encodeURIComponent(password)}@${host}:${port}`;
}
