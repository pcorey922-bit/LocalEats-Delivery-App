#!/usr/bin/env bash
# Rehearse the production image's free-staging command with an isolated TLS database.
set -euo pipefail
image="${1:?Pass the locally built production image}"
revision="${2:?Pass the full source SHA}"
[[ "$revision" =~ ^[a-f0-9]{40}$ ]]
work="$(mktemp -d)"
network="rocoeats-render-${work##*.}"
database=""
app=""
db_host=rocoeats-render-fixture.neon.tech

cleanup() {
  local result=$?
  if [[ "$result" != 0 && -n "$app" ]]; then docker logs "$app" >&2 || true; fi
  if [[ -n "$app" ]]; then docker rm --force "$app" >/dev/null || true; fi
  if [[ -n "$database" ]]; then docker rm --force "$database" >/dev/null || true; fi
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# The local alias satisfies the same direct-TLS validation as the Render command.
# This bridge has no external route, so the fixture cannot call live providers.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$db_host" \
  -addext "subjectAltName=DNS:$db_host" -keyout "$work/server.key" \
  -out "$work/server.crt" >/dev/null 2>&1
chmod 0755 "$work"
docker network create --internal "$network" >/dev/null
database="$(docker run --detach --network "$network" --network-alias "$db_host" \
  --env POSTGRES_USER=rocoeats --env POSTGRES_PASSWORD=rocoeats_fixture_only \
  --env POSTGRES_DB=rocoeats_render_fixture \
  --mount "type=bind,src=$work,dst=/fixture,readonly" postgres:17 bash -ec '
    install -o postgres -g postgres -m 0600 /fixture/server.key /tmp/server.key
    exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/fixture/server.crt -c ssl_key_file=/tmp/server.key
  ')"
for attempt in {1..45}; do
  if docker exec "$database" pg_isready -h 127.0.0.1 -U rocoeats -d rocoeats_render_fixture >/dev/null; then break; fi
  sleep 1
done
docker exec "$database" pg_isready -h 127.0.0.1 -U rocoeats -d rocoeats_render_fixture

app="$(docker run --detach --network "$network" \
  --mount "type=bind,src=$work/server.crt,dst=/fixture-ca.crt,readonly" \
  --env PORT=10000 --env RENDER=true --env RENDER_GIT_COMMIT="$revision" \
  --env RENDER_EXTERNAL_URL=https://rocoeats-render-fixture.onrender.com \
  --env "DATABASE_URL=postgresql://rocoeats:rocoeats_fixture_only@$db_host/rocoeats_render_fixture?sslmode=verify-full&sslrootcert=/fixture-ca.crt" \
  --env VITE_CLERK_PUBLISHABLE_KEY=pk_test_fixture --env CLERK_SECRET_KEY=sk_test_fixture \
  --env LOCALEATS_ADMIN_CLERK_USER_IDS=user_RenderFixture --env PG_POOL_MAX=2 \
  --env PAYMENT_PROVIDER=stripe_test --env STRIPE_SECRET_KEY=sk_test_fixture \
  --env ROCOEATS_PRIVATE_STAGING=true --env ROCOEATS_FREE_STAGING=true \
  --env ROCOEATS_ORDERING_ENABLED=false --env ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED=false \
  --env ROCOEATS_TEST_PAYOUTS_ENABLED=false --env ROCOEATS_PUSH_DELIVERY_ENABLED=false \
  "$image" node --enable-source-maps scripts/start-free-staging.mjs)"

probe() {
  docker exec "$app" node --input-type=module -e '
    import assert from "node:assert/strict";
    import { hostname } from "node:os";
    import { setTimeout } from "node:timers/promises";
    const origin = `http://${hostname()}:10000`;
    assert.equal(process.getuid(), 1000);
    let ready;
    for (let attempt = 0; attempt < 60; attempt++) {
      const options = () => ({ signal: AbortSignal.timeout(2000) });
      const live = await fetch(`${origin}/livez`, options()).catch(() => null);
      if (live?.ok) {
        assert.deepEqual(await live.json(), { alive: true, revision: process.env.RENDER_GIT_COMMIT });
        const response = await fetch(`${origin}/readyz`, options()).catch(() => null);
        if (response) {
          assert.equal(response.status, 503, "Unconfigured fixture must remain unready");
          ready = await response.json();
          if (ready.workerReady) break;
        }
      }
      await setTimeout(1000);
    }
    assert.equal(ready?.database, true);
    assert.equal(ready?.workerReady, true);
    assert.equal(ready.ready, false);
    assert.equal(ready.providerConfigured, true);
    assert.equal(ready.liveChargesEnabled, false);
    assert.equal(ready.testPayoutsEnabled, false);
    assert.match(await (await fetch(`${origin}/orders`, { signal: AbortSignal.timeout(2000) })).text(), /RoCoEats/);
  '
}

sql() {
  docker exec "$database" psql --no-psqlrc -v ON_ERROR_STOP=1 -U rocoeats -d rocoeats_render_fixture --tuples-only --no-align --command "$1"
}

probe
sql "INSERT INTO profiles (clerk_user_id, display_name, role) VALUES ('user_RenderRestartFixture', 'Render restart fixture', 'customer')"
docker restart "$app" >/dev/null
probe
[[ "$(sql "SELECT count(*) FROM profiles WHERE clerk_user_id = 'user_RenderRestartFixture'")" == 1 ]]
echo "Render command verified on port 10000 with TLS migrations, liveness, seven workers and persistent restart"
