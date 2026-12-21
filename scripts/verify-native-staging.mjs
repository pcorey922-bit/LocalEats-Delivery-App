import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { assertNativeStagingReadiness, nativeStagingEnvironment } from './prepare-native-staging.mjs';

export async function verifyNativeStaging(config, expectedRevision, audience = 'customer', fetcher = fetch) {
  nativeStagingEnvironment(config);
  if (!/^[a-f0-9]{40}$/.test(expectedRevision ?? '')) {
    throw new Error('Provide the full approved deployed backend SHA before running native staging');
  }

  async function request(path, acceptedStatuses, options) {
    const response = await fetcher(config.apiOrigin + path, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(45000),
    });
    if (!acceptedStatuses.includes(response.status)) throw new Error(`Native staging check failed for ${path}`);
    return response;
  }

  async function requireRevision() {
    const live = await (await request('/livez', [200])).json();
    if (live.alive !== true || live.revision !== expectedRevision) {
      throw new Error('Staging does not serve the approved backend revision');
    }
  }

  await requireRevision();
  const health = await (await request('/readyz', [200, 503])).json();
  if (health.database !== true || health.providerConfigured !== true || health.liveChargesEnabled !== false ||
      health.testPayoutsEnabled !== false || health.geographicDelivery?.municipalEnforcementEnabled !== false) {
    throw new Error('Staging must confirm database access, Stripe TEST, and closed charge, payout and municipal gates');
  }

  const mobilePath = '/api/mobile/readiness';
  const mobile = await (await request(mobilePath, [200])).json();
  assertNativeStagingReadiness(mobile, config, audience);
  for (const origin of ['https://localhost', 'capacitor://localhost']) {
    const preflight = await request(mobilePath, [200, 204], {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,x-rocoeats-guest-token' },
    });
    const allowedHeaders = (preflight.headers.get('access-control-allow-headers') ?? '')
      .toLowerCase().split(',').map(header => header.trim());
    if (preflight.headers.get('access-control-allow-origin') !== origin ||
        !['authorization', 'x-rocoeats-guest-token'].every(header => allowedHeaders.includes(header))) {
      throw new Error('Native CORS must be deployed before device testing');
    }
  }
  await requireRevision();
  return { backendRevision: expectedRevision, apiOrigin: config.apiOrigin, audience };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const config = JSON.parse(await readFile(new URL('../config/native-staging.json', import.meta.url), 'utf8'));
    const evidence = await verifyNativeStaging(config, process.env.ROCOEATS_NATIVE_BACKEND_REVISION, process.env.ROCOEATS_NATIVE_AUDIENCE);
    if (process.argv[2]) await writeFile(process.argv[2], `${JSON.stringify(evidence, null, 2)}\n`);
    console.log('Verified the approved staging revision, native contract, and public staging safeguards.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Native staging verification failed');
    process.exitCode = 1;
  }
}
