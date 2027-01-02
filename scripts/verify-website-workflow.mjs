import { verifyDriverOnboarding } from './driver-onboarding-browser-checks.mjs';
import { verifyCheckout } from './checkout-browser-checks.mjs';
import { verifyMenuEditor } from './menu-editor-browser-checks.mjs';
import { verifyMenuCategories } from './menu-category-browser-checks.mjs';
import { verifyGuestService } from './guest-service-browser-checks.mjs';
import { verifyPublicInformation } from './public-information-browser-checks.mjs';
import { verifyNativeStartupBootstrap, verifyNativeCustomerStartup } from './native-startup-browser-checks.mjs';
import {verifyNativeClerkDriver} from './native-clerk-browser-checks.mjs';
import { verifyDriverApp } from './driver-app-browser-checks.mjs';
import { verifyOperationsRefresh } from './operations-refresh-browser-checks.mjs';
// Real website + API + migrated, disposable PGlite database. Only Clerk and
// payment provider are simulated. This is NOT a Stripe TEST transaction.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(path.join(root, 'artifacts/api-server/package.json'));
const { build } = require('esbuild');
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || 'playwright-core');
const web = await mkdtemp(path.join(tmpdir(), 'rocoeats-workflow-'));
const apiTmp = path.join(root, 'artifacts/api-server/tmp');
await mkdir(apiTmp, { recursive: true });
const backend = await mkdtemp(path.join(apiTmp, 'browser-'));
let browser, server;
const pages = [], browserErrors = [], unexpectedMapsRequests = [];

async function checkWorkspaceLayout(page, controls, workspace) {
  const original = page.viewportSize();
  try {
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: original.height });
      for (const control of controls) {
        const box = await control.boundingBox();
        assert.ok(box && box.height >= 44, `${workspace} action is too small at ${width}px`);
        assert.ok(box.x >= -1 && box.x + box.width <= width + 1, `${workspace} action overflows at ${width}px`);
      }
      const documentWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(documentWidth <= width + 1, `${workspace} causes horizontal page scrolling at ${width}px (${documentWidth}px content)`);
    }
  } finally {
    await page.setViewportSize(original);
  }
}
const mapsScriptFixture = `
    window.google = { maps: { importLibrary: async library => ({
      maps: { Map: class { constructor(element, options) {
        element.dataset.fixtureMapLatitude = options.center.lat;
      } } },
      marker: { AdvancedMarkerElement: class {} },
      core: { LatLngBounds: class { extend() {} } },
    })[library] } };
    window.__rocoDispatchMapsReady();
  `;
const nativeAudience = process.env.ROCOEATS_NATIVE_BOOT_AUDIENCE || ((process.env.ROCOEATS_NATIVE_CLERK_BROWSER === 'true' || process.env.ROCOEATS_DRIVER_APP_BROWSER === 'true' || process.env.ROCOEATS_NATIVE_BOOT_BROWSER === 'true') ? 'driver' : 'customer');
assert.ok(['customer','driver'].includes(nativeAudience));
try {
  // Never inherit hosted credentials, database connections, or ordering windows.
  for (const key of ['TEST_DATABASE_URL', 'DATABASE_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'CLERK_SECRET_KEY', 'ROCOEATS_PRIVATE_STAGING', 'LOCALEATS_ADMIN_CLERK_USER_IDS', 'ROCOEATS_OWNER_DRIVER_CLERK_USER_IDS']) delete process.env[key];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', PAYMENT_PROVIDER: 'sandbox', ROCOEATS_ORDERING_ENABLED: 'true', ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED: 'false', API_MUTATION_LIMIT_PER_MINUTE: '10000', WEB_DIST_DIR: web });
  process.env.ROCOEATS_GOOGLE_MAPS_BROWSER_KEY = 'offline-maps-fixture';
  process.env.ROCOEATS_GOOGLE_MAPS_MAP_ID = 'offline-map-id';
  const cssDir = path.join(root, 'artifacts/localeats/dist/public/assets');
  const css = (await readdir(cssDir)).find(f => f.endsWith('.css'));
  await writeFile(path.join(web, 'app.css'), await readFile(path.join(cssDir, css)));
  await writeFile(path.join(web, 'index.html'), '<!doctype html><html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/app.js"></script></html>');
  await writeFile(path.join(web, 'logo.svg'), await readFile(path.join(root, 'artifacts/localeats/public/logo.svg')));
  await build({
    stdin: { contents: process.env.ROCOEATS_NATIVE_BOOT_BROWSER === 'true' ? `import './src/main.tsx';` : `import React from 'react'; import {createRoot} from 'react-dom/client'; import App from './src/App'; createRoot(document.getElementById('root')).render(<App/>);`, resolveDir: path.join(root, 'artifacts/localeats'), loader: 'tsx' },
    outfile: path.join(web, 'app.js'), bundle: true, platform: 'browser', format: 'esm', jsx: 'automatic', logLevel: 'silent', loader: { '.css': 'empty' },
    define: { 'import.meta.env.VITE_NATIVE_DRIVER_AUTH': JSON.stringify(process.env.ROCOEATS_NATIVE_CLERK_BROWSER === 'true'?'true':'false'), 'import.meta.env.VITE_DEMO_MODE': '"false"', 'import.meta.env.DEV': 'false', 'import.meta.env.VITE_APP_AUDIENCE': JSON.stringify(nativeAudience), 'process.env.NODE_ENV': '"development"', 'import.meta.env.BASE_URL': '"/"', 'import.meta.env.VITE_CLERK_PUBLISHABLE_KEY': '"fixture"', 'import.meta.env.VITE_CLERK_PROXY_URL': 'undefined', 'import.meta.env.VITE_API_ORIGIN': process.env.ROCOEATS_NATIVE_CLERK_BROWSER === 'true' ? JSON.stringify('https://localeats-delivery-app.onrender.com') : 'undefined', 'import.meta.env.VITE_GOOGLE_MAPS_API_KEY': 'undefined', 'import.meta.env.VITE_GOOGLE_MAPS_MAP_ID': 'undefined' },
    plugins: [{ name: 'test-only-clerk', setup(b) {
      b.onResolve({ filter: /^@\// }, args => b.resolve(path.join(root, 'artifacts/localeats/src', args.path.slice(2)), { kind: args.kind, resolveDir: root, namespace: 'file' }));
      b.onResolve({ filter: /^@capacitor\/core$/ }, () => ({ path: 'core', namespace: 'native-fixture-core' }));
      b.onResolve({ filter: /^\//, namespace: 'native-fixture-core' }, args => ({ path: args.path, namespace: 'file' }));
      b.onLoad({ filter: /.*/, namespace: 'native-fixture-core' }, () => { const source = path.join(root, 'artifacts/localeats/node_modules/@capacitor/core/dist/index.js'); return { loader: 'js', contents: `export * from ${JSON.stringify(source)}; import {Capacitor as original,registerPlugin as originalRegister} from ${JSON.stringify(source)}; export const Capacitor={...original,isNativePlatform:()=>!!window.qaNativeBootstrap,getPlatform:()=>window.qaNativeBootstrap?'android':'web'};
        const nativeState=()=>({isLoaded:true,isSignedIn:!!window.qaUserId&&sessionStorage.getItem('qa-native-signed-out')!=='1',...(window.qaUserId?{userId:window.qaUserId,sessionId:'sess_native_fixture',fullName:'Native fixture'}:{})});
        export const registerPlugin=(name,implementations)=>name==='RoCoEatsCustomerAuthReturn'?{
          consume:async()=>{const pending=window.qaCustomerAuthReturn===true;window.qaCustomerAuthReturn=false;return {pending}},
          reportRoute:async({result})=>{window.qaCustomerAuthReturnOutcome=result},
          addListener:async(_event,callback)=>{window.qaCustomerAuthReturnListener=callback;return {remove:async()=>{delete window.qaCustomerAuthReturnListener}}}
        }:name==='RoCoEatsNativeClerk'?{
          getState:async()=>{window.qaNativeSdkReads=(window.qaNativeSdkReads||0)+1;if(window.qaNativeStateFailure)throw Error('Simulated SDK unavailable');return nativeState()},
          getToken:async({expectedPrincipal})=>{if(expectedPrincipal!==window.qaUserId||sessionStorage.getItem('qa-native-signed-out')==='1')throw Error('Simulated native principal changed');return{token:'simulated-native-sdk-token'}},
          signInWithTicket:async()=>{window.qaNativeTicketCalls=(window.qaNativeTicketCalls||0)+1;sessionStorage.removeItem('qa-native-signed-out');return nativeState()},
          cancelAuthRequest:async()=>{},signOut:async()=>{sessionStorage.setItem('qa-native-signed-out','1');return{isLoaded:true,isSignedIn:false}}
        }:originalRegister(name,implementations);` }; });
      b.onResolve({filter:/^@capacitor\/geolocation$/},()=>({path:'geolocation',namespace:'native-fixture-geolocation'}));
      b.onLoad({filter:/.*/,namespace:'native-fixture-geolocation'},()=>({loader:'js',contents:`export const Geolocation={getCurrentPosition:async()=>{if(window.qaLocationFailure)throw {code:window.qaLocationFailure};return {timestamp:Date.now()-(window.qaLocationAge||0),coords:{latitude:35.86,longitude:-84.67,accuracy:9}}},watchPosition:async(options,callback)=>{window.qaForegroundWatchStarts=(window.qaForegroundWatchStarts||0)+1;window.qaEmitForegroundFix=position=>callback(position);return 'qa-foreground-watch';},clearWatch:async()=>{window.qaClearedForegroundWatch=(window.qaClearedForegroundWatch||0)+1}};`}));
      b.onResolve({filter:/^@capacitor\/browser$/},()=>({path:'browser',namespace:'native-fixture-browser'}));
      b.onLoad({filter:/.*/,namespace:'native-fixture-browser'},()=>({loader:'js',contents:`export const Browser={open:async({url})=>{window.qaOpenedNativeBrowser=url},close:async()=>{}};`}));
      b.onResolve({ filter: /^@capacitor\/app$/ }, () => ({ path: 'app', namespace: 'native-fixture-app' }));
      b.onLoad({filter:/.*/,namespace:'native-fixture-app'},()=>({loader:'js',contents:`
        export const App={getInfo:async()=>({id:'${nativeAudience==='driver'?'com.rocoeats.driver.staging':'com.rocoeats.app.staging'}'}),getState:async()=>({isActive:true}),getLaunchUrl:async()=>window.qaNativeLaunchUrl?{url:window.qaNativeLaunchUrl}:undefined,
        addListener:async(name,callback)=>{window.qaAppListeners??={};window.qaAppListenerSets??={};const callbacks=window.qaAppListenerSets[name]??=new Set();callbacks.add(callback);window.qaAppListeners[name]=event=>{for(const listener of [...callbacks])listener(event)};return{remove:async()=>{callbacks.delete(callback);if(!callbacks.size)delete window.qaAppListeners[name]}}}};`}));
      if(process.env.ROCOEATS_NATIVE_CLERK_BROWSER==='true'){
        b.onResolve({filter:/^@capacitor\/push-notifications$/},()=>({path:'push',namespace:'native-fixture-push'}));
        b.onLoad({filter:/.*/,namespace:'native-fixture-push'},()=>({loader:'js',contents:`export const PushNotifications={
          addListener:async(name,callback)=>{window.qaPushListeners??={};window.qaPushListenerSets??={};const listeners=window.qaPushListenerSets[name]??=new Set();listeners.add(callback);window.qaPushListeners[name]=event=>{for(const cb of [...listeners])cb(event)};return{remove:async()=>{listeners.delete(callback);if(!listeners.size)delete window.qaPushListeners[name]}}},
          checkPermissions:async()=>({receive:window.qaPushPermissionGranted?'granted':'prompt'}),requestPermissions:async()=>{window.qaPushPermissionRequests=(window.qaPushPermissionRequests||0)+1;return{receive:window.qaPushPermissionGranted?'granted':'denied'}},
          createChannel:async()=>{},register:async()=>{if(!window.qaAllowNativeRegister)throw Error('Provider registration forbidden in lifecycle fixture');window.qaRegisterCalls=(window.qaRegisterCalls||0)+1;window.qaPushListeners.registration({value:window.qaNativePushToken})},unregister:async()=>{window.qaUnregisterCalls=(window.qaUnregisterCalls||0)+1}};`}));
      }
      b.onResolve({ filter: /^@clerk\/react\/internal$/ }, () => ({ path: 'internal', namespace: 'clerk-fixture' }));
      b.onResolve({ filter: /^@clerk\/react$/ }, () => ({ path: 'react', namespace: 'clerk-fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'clerk-fixture' }, args => ({ resolveDir: path.join(root, 'artifacts/localeats'), loader: 'js', contents: args.path === 'internal'
        ? 'export const publishableKeyFromHost=(_host,key)=>key;'
        : `import { useSyncExternalStore } from 'react';
           const subscribe=callback=>{window.addEventListener('qa-auth-change',callback);return()=>window.removeEventListener('qa-auth-change',callback)};
           export const useAuth=()=>{useSyncExternalStore(subscribe,()=>String(window.qaAuthReady)+String(window.qaUserId)+String(window.qaAuthRevision));return{isLoaded:window.qaAuthReady!==false,isSignedIn:!!window.qaUserId,userId:window.qaUserId,getToken:async(options)=>{window.qaWebTokenCalls=(window.qaWebTokenCalls||0)+1;if(options?.skipCache){window.qaTokenRefreshes=(window.qaTokenRefreshes||0)+1;if(sessionStorage.getItem('qa-stall-refresh')==='1')return new Promise(()=>{});return 'qa-refreshed-token'}return null}}};
           export const useUser=()=>({isLoaded:true,user:window.qaUserId?{id:window.qaUserId,fullName:'Browser tester'}:null});
           export const ClerkProvider=({children})=>window.qaProviderBlocked?null:children;
           export const SignIn=()=>null, SignUp=()=>null;
           export const useSignIn=()=>({});
           export const useClerk=()=>({addListener:()=>()=>{},signOut:async()=>{location.assign('/')}});` }));
    } }],
  });
  const backendFile = path.join(backend, 'server.mjs');
  await build({
    entryPoints: [path.join(root, 'artifacts/api-server/tests/website-browser-server.ts')], outfile: backendFile, bundle: true, platform: 'node', format: 'esm',
    external: ['@electric-sql/pglite', 'stripe', 'express', 'pg', 'cors', 'pino', 'pino-http', '@clerk/shared/*', 'firebase-admin/*'],
    plugins: [{ name: 'isolated-services', setup(b) {
      b.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: path.join(root, 'artifacts/api-server/tests/database.ts') }));
      b.onResolve({ filter: /^@clerk\/express$/ }, () => ({ path: path.join(root, 'artifacts/api-server/tests/clerk.ts') }));
    } }],
  });
  const fixture = await import(pathToFileURL(backendFile));
  server = await fixture.start(root);
  const { origin } = server, { ids } = fixture;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
  async function actor(role, options = {}) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ...options });
    await context.route(/^https:\/\/(maps\.googleapis\.com|maps\.gstatic\.com)\//, route => {
      const { hostname, pathname } = new URL(route.request().url());
      if (hostname === 'maps.googleapis.com' && pathname === '/maps/api/js')
        return route.fulfill({ contentType: 'application/javascript', body: mapsScriptFixture });
      unexpectedMapsRequests.push(`${hostname}${pathname}`);
      return route.abort('blockedbyclient');
    });
    await context.grantPermissions(['geolocation'], { origin });
    await context.addInitScript(id => { window.qaUserId = sessionStorage.getItem('qa-user') || id; window.qaAuthReady = sessionStorage.getItem('qa-pending') !== '1'; }, ids[role] || null);
    await context.route(url => url.origin === origin && url.pathname.startsWith('/api/'), async route => {
      try {
        const id = await route.request().frame().evaluate(() => window.qaUserId);
        await route.continue({ headers: { ...route.request().headers(), ...(id ? { 'x-test-user': id } : {}) } });
      } catch { await route.abort().catch(() => {}); }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => {
      const details = `${role ?? 'guest'} at ${new URL(page.url()).pathname}: ${error.stack ?? error.message}`;
      browserErrors.push(details);
      console.error('Browser fixture exception:', details);
    });
    pages.push(page);
    return page;
  }
  async function api(role, url, method = 'GET', body) {
    const response = await fetch(origin + '/api' + url, { method, headers: { ...(ids[role] ? { 'x-test-user': ids[role] } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${method} ${url}: ${response.status} ${await response.clone().text()}`);
    return response.json();
  }
  const verifyIndependentDriver = async () => {
    process.env.ROCOEATS_PRIVATE_STAGING = 'true';
    process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS = ids.applicant;
    try {
      await verifyDriverOnboarding({ actor, api, origin, ids, expireDriverConnection: fixture.expireDriverConnection });
    } finally {
      delete process.env.ROCOEATS_PRIVATE_STAGING;
      delete process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS;
    }
  };
  if(process.env.ROCOEATS_NATIVE_CLERK_BROWSER==='true'){await verifyNativeClerkDriver({actor,api,origin,ids,seedInbox:fixture.seedInbox});}
  else if (process.env.ROCOEATS_NATIVE_BOOT_BROWSER === 'true') {
    if(nativeAudience==='customer') await verifyNativeCustomerStartup({actor,api,origin});
    else await verifyNativeStartupBootstrap({ actor, origin });
  } else if (process.env.ROCOEATS_DRIVER_APP_BROWSER === 'true') {
    await verifyDriverApp({ actor, api, origin });
  } else if (process.env.ROCOEATS_ONBOARDING_ONLY === 'true') {
    await verifyIndependentDriver();
  } else if (process.env.ROCOEATS_OPERATIONS_REFRESH_ONLY === 'true') {
    await verifyOperationsRefresh({ actor, api, origin });
  } else if (process.env.ROCOEATS_PUBLIC_INFO_ONLY === 'true') {
    await verifyPublicInformation({ actor, origin });
  } else if (process.env.ROCOEATS_GUEST_SERVICE_ONLY === 'true') {
    await verifyGuestService({ actor, api, origin, ids });
  } else if (process.env.ROCOEATS_MENU_ONLY === 'true') {
    const restaurant = await actor('restaurant'), customer = await actor('customer');
    await restaurant.goto(origin + '/restaurant');
    await verifyMenuEditor({ restaurant, customer, api, origin, ids });
    await verifyMenuCategories({ restaurant, api, ids });
  } else {
  await verifyCheckout({ actor, origin, ids });
  if (process.env.ROCOEATS_CHECKOUT_ONLY !== 'true') {
  await verifyIndependentDriver();
  const customer = await actor('customer');
  await customer.goto(origin + '/dashboard');
  const customerWorkspace = customer.getByTestId('list-dashboard-sections');
  const browseFood = customerWorkspace.getByRole('link', { name: /^Find food/ });
  const myOrders = customerWorkspace.getByRole('link', { name: /^My orders/ });
  await browseFood.waitFor();
  await checkWorkspaceLayout(customer, [browseFood, myOrders], 'Customer dashboard');
  await customer.goto(origin);
  await customer.getByRole('link', { name: 'Browse Restaurants & Menus', exact: true }).click();
  await customer.getByLabel('Search approved restaurants').fill('Browser Test');
  await customer.getByRole('link', { name: 'View menu' }).click();
  await customer.getByRole('heading', { name: 'Browser Test Kitchen', exact: true }).waitFor();
  const cartLink = customer.getByRole('link', { name: 'Cart (0)', exact: true });
  await cartLink.waitFor();
  await checkWorkspaceLayout(customer, [cartLink, customer.getByRole('button', { name: 'Add to cart', exact: true }).first()], 'Customer menu');
  assert.equal(await customer.locator('.roco-menu-toolbar').evaluate(el => getComputedStyle(el).position), 'sticky');
  const menuToggle = customer.getByRole('button', { name: 'Menu', exact: true });
  await menuToggle.click();
  const customerNav = customer.getByRole('navigation', { name: 'Main navigation', exact: true });
  for (const name of ['Administrator', 'Dispatch & orders', 'Driver', 'Restaurant']) assert.equal(await customerNav.getByRole('link', { name, exact: true }).count(), 0);
  await customerNav.getByRole('link', { name: 'Find food', exact: true }).press('Escape');
  assert.equal(await menuToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await menuToggle.evaluate(el => el === document.activeElement), true);
  await customer.getByLabel('Green beans (+$1.50)', { exact: true }).check();
  await customer.locator('.roco-menu-item').filter({ has: customer.locator('strong', { hasText: /^Local supper$/ }) }).getByLabel('Preparation instructions (optional)').fill('No onions');
  await customer.locator('.roco-menu-item').filter({ has: customer.locator('strong', { hasText: /^Local supper$/ }) }).getByRole('button', { name: 'Add to cart', exact: true }).click();
  await customer.getByRole('link', { name: 'Cart (1)', exact: true }).click();
  await customer.getByRole('button', { name: 'Add address', exact: true }).click();
  await customer.getByLabel('Street address', { exact: true }).fill('200 Test Delivery');
  await customer.getByLabel('City', { exact: true }).fill('Rockwood');
  await customer.getByLabel('ZIP code', { exact: true }).fill('37854');
  await customer.getByLabel('Delivery instructions', { exact: true }).fill('Meet at door');
  await customer.getByRole('button', { name: 'Save address', exact: true }).click();
  await customer.getByLabel('Driver tip (dollars)').fill('3');
  await customer.getByRole('button', { name: 'Calculate test total', exact: true }).click();
  const savedResponse = customer.waitForResponse(r => r.url().endsWith('/api/orders') && r.request().method() === 'POST');
  await customer.getByRole('button', { name: /^Create order ·/ }).click();
  const saved = await savedResponse;
  assert.equal(saved.status(), 201);
  const order = await saved.json();
  assert.equal(order.items[0].specialInstructions, 'No onions');
  assert.equal(order.items[0].modifierSnapshot[0].option, 'Green beans');
  const checkoutPath = `**/api/orders/${order.id}/checkout`;
  const operationPath = `**/api/orders/${order.id}/financial-operations`;
  const operationId = 'checkout-browser-fixture';
  let denyCheckoutRead = true;
  let savedCheckout = false;
  let checkoutWrites = 0;
  let checkoutState = 'succeeded';
  await customer.route(checkoutPath, async route => {
    checkoutWrites++;
    const upstream = await route.fetch({ headers: { ...route.request().headers(), 'x-test-user': ids.customer } });
    savedCheckout = upstream.ok();
    await route.fulfill({ response: upstream, json: { ...await upstream.json(), operationId } });
  });
  await customer.route(operationPath, route => denyCheckoutRead
    ? route.fulfill({ status: 403, json: { error: 'Checkout access denied' } })
    : route.fulfill({ json: savedCheckout ? [
      { id: operationId, kind: 'checkout', state: checkoutState, result: checkoutState === 'succeeded' ? { url: 'https://checkout.example.invalid/test' } : null },
      { id: 'older-checkout-fixture', kind: 'checkout', state: 'succeeded', result: { url: 'https://checkout.example.invalid/older' } },
    ] : [] }));
  const orderHistoryPath = '**/api/orders/me';
  await customer.route(orderHistoryPath, async route => {
    // Playwright retries only ECONNRESET here. Keep the checkout POST single-shot.
    const response = await route.fetch({
      headers: { ...route.request().headers(), 'x-test-user': ids.customer },
      maxRetries: 1,
      maxRedirects: 0,
    });
    const orders = await response.json();
    await route.fulfill({ response, json: orders.map(item => item.id === order.id ? { ...item, paymentStatus: 'failed' } : item) });
  });
  await customer.getByRole('link', { name: 'Track order', exact: true }).click();
  await customer.waitForURL(origin + '/orders');
  const prepareCheckout = customer.getByRole('button', { name: 'Prepare secure test payment', exact: true });
  await customer.getByRole('alert').filter({ hasText: 'Checkout access denied' }).waitFor();
  assert.equal(await prepareCheckout.isDisabled(), true);
  assert.equal(checkoutWrites, 0);
  denyCheckoutRead = false;
  const checkoutRead = customer.waitForResponse(response => response.url().endsWith(`/api/orders/${order.id}/financial-operations`) && response.ok());
  await customer.getByRole('button', { name: 'Retry checkout status', exact: true }).click();
  await checkoutRead;
  assert.equal(checkoutWrites, 0, 'Restoring a checkout status read must not POST');
  const checkoutResponse = customer.waitForResponse(response => response.url().endsWith(`/api/orders/${order.id}/checkout`) && response.request().method() === 'POST');
  await prepareCheckout.click();
  // A completed browser click does not imply the server has committed checkout.
  // Wait for that prerequisite before sending the simulator confirmation.
  const checkoutResult = await checkoutResponse;
  assert.equal(checkoutResult.status(), 200);
  assert.equal((await checkoutResult.json()).mode, 'sandbox');
  const openCheckout = customer.getByRole('button', { name: 'Open Stripe test checkout', exact: true });
  await openCheckout.waitFor();
  checkoutState = 'processing';
  await customer.reload();
  await customer.getByRole('button', { name: 'Preparing secure checkout…', exact: true }).waitFor();
  assert.equal(await openCheckout.count(), 0, 'An older attempt cannot replace the current processing checkout');
  checkoutState = 'reconciliation';
  await customer.getByRole('alert').filter({ hasText: 'Payment setup needs support review' }).waitFor();
  assert.equal(await prepareCheckout.isDisabled(), true, 'Held checkout cannot be resubmitted');
  assert.equal(await openCheckout.count(), 0, 'Held checkout cannot expose an older link');
  checkoutState = 'succeeded';
  await customer.reload();
  await openCheckout.waitFor();
  assert.equal(checkoutWrites, 1, 'Reloading order history must recover checkout without a second POST');
  denyCheckoutRead = true;
  await customer.getByRole('alert').filter({ hasText: 'Checkout access denied' }).waitFor();
  assert.equal(await openCheckout.count(), 0);
  denyCheckoutRead = false;
  await openCheckout.waitFor();

  const confirmationPath = `${origin}/api/orders/${order.id}/confirmation`;
  const refreshConfirmation = customer.getByRole('button', { name: 'Refresh restaurant confirmation', exact: true });
  let confirmationReads = 0;
  let heldConfirmation;
  await customer.route(confirmationPath, async route => {
    confirmationReads++;
    await heldConfirmation;
    await route.fulfill({ json: { mode: 'electronic', status: null, orderStatus: 'placed', preparationMinutes: null } });
  });
  const viewport = customer.viewportSize();
  await customer.setViewportSize({ width: 412, height: 915 });
  await customer.clock.install();
  const firstConfirmation = customer.waitForResponse(confirmationPath);
  await customer.reload();
  await firstConfirmation;
  await refreshConfirmation.waitFor();
  let releaseConfirmation;
  heldConfirmation = new Promise(resolve => { releaseConfirmation = resolve; });
  const pollRequest = customer.waitForRequest(confirmationPath);
  const pollResponse = customer.waitForResponse(confirmationPath);
  try {
    await customer.clock.fastForward(10001);
    await pollRequest;
    await customer.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    assert.equal(await refreshConfirmation.isEnabled(), true, 'Automatic confirmation polling must leave the button enabled');
    const started = confirmationReads;
    await refreshConfirmation.click();
    assert.equal(await refreshConfirmation.isDisabled(), true, 'Manual refresh is busy until the read completes');
    assert.equal(confirmationReads, started, 'A manual click joins the in-flight read');
  } finally {
    releaseConfirmation();
  }
  assert.ok((await pollResponse).ok());
  await refreshConfirmation.click({ trial: true });
  await customer.unroute(confirmationPath);
  if (viewport) await customer.setViewportSize(viewport);
  await customer.unroute(checkoutPath);
  await customer.unroute(operationPath);
  await customer.unroute(orderHistoryPath);
  // Explicit stand-in for provider confirmation: only the simulator endpoint.
  // No Stripe API, hosted checkout, card, webhook delivery or transfer occurs.
  await api('customer', `/orders/${order.id}/sandbox-payment`, 'POST', { outcome: 'succeeded' });
  await customer.reload();
  await customer.getByText('Payment succeeded · collected', { exact: true }).waitFor();
  const restaurant = await actor('restaurant');
  await restaurant.goto(origin + '/restaurant');
  await restaurant.getByRole('button', { name: 'Menu', exact: true }).click();
  const restaurantNav = restaurant.getByRole('navigation', { name: 'Main navigation', exact: true });
  await restaurantNav.getByRole('link', { name: 'Restaurant', exact: true }).waitFor();
  assert.equal(await restaurantNav.getByRole('link', { name: 'Restaurant', exact: true }).getAttribute('aria-current'), 'page');
  assert.equal(await restaurantNav.getByRole('link', { name: 'Driver', exact: true }).count(), 0);
  const profileTab = restaurant.getByRole('tab', { name: 'Business profile', exact: true });
  const incomingTab = restaurant.getByRole('tab', { name: 'Incoming orders', exact: true });
  const capacityField = restaurant.getByLabel('Maximum open orders (blank for unlimited)', { exact: true });
  const saveHours = restaurant.getByRole('button', { name: 'Save opening hours', exact: true });
  await capacityField.fill('7');
  await profileTab.press('ArrowLeft');
  assert.equal(await incomingTab.evaluate(el => el === document.activeElement), true);
  assert.equal(await profileTab.getAttribute('aria-selected'), 'true', 'Moving focus preserves the current work');
  assert.equal(await capacityField.inputValue(), '7');
  await incomingTab.press('Home');
  assert.equal(await profileTab.evaluate(el => el === document.activeElement), true);
  const hoursPath = '**/api/restaurants/me/availability/settings';
  let failureStatus = 503;
  const failRead = route => route.request().method() === 'GET'
    ? route.fulfill({ status: failureStatus, json: { error: 'Hours fixture denial' } })
    : route.fallback();
  const profilePanel = restaurant.getByRole('tabpanel', { name: 'Business profile', exact: true });
  const retryHours = profilePanel.getByRole('button', { name: 'Retry opening hours', exact: true });
  await restaurant.route(hoursPath, failRead);
  await restaurant.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await retryHours.waitFor();
  assert.equal(await capacityField.inputValue(), '7', 'An outage preserves the unsaved capacity');
  assert.equal(await saveHours.isDisabled(), true);
  failureStatus = 403;
  await retryHours.click();
  await saveHours.waitFor({ state: 'hidden' });
  assert.equal(await capacityField.count(), 0, 'Denied access removes the cached editing form');
  await restaurant.unroute(hoursPath, failRead);
  await retryHours.click();
  await saveHours.waitFor();
  await profileTab.press('End');
  await incomingTab.press('Enter');
  await restaurant.getByRole('tabpanel', { name: 'Incoming orders', exact: true }).waitFor();
  assert.equal(await incomingTab.getAttribute('aria-selected'), 'true');
  console.log('PASS: restaurant keyboard tabs preserve drafts until activation; hours outages preserve drafts and deny writes, and authorization loss removes the form until an authorized read.');
  const restaurantOrder = restaurant.locator('article.roco-card').filter({ has: restaurant.getByRole('heading', { name: `Order ${order.id.slice(0, 8)}`, exact: true }) });
  const restaurantStatusPath = `**/api/orders/${order.id}`;
  let releaseStatusWrite;
  const pausedStatusWrite = new Promise(resolve => { releaseStatusWrite = resolve; });
  let acceptanceWrites = 0;
  await restaurant.route(restaurantStatusPath, async route => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    acceptanceWrites++;
    await pausedStatusWrite;
    const upstream = await route.fetch({ headers: { ...route.request().headers(), 'x-test-user': ids.restaurant } });
    assert.ok(upstream.ok());
    await route.abort('failed');
  });
  const acceptOrder = restaurantOrder.getByRole('button', { name: 'Mark accepted', exact: true });
  await acceptOrder.waitFor();
  await checkWorkspaceLayout(restaurant, [restaurant.getByRole('tab', { name: 'Incoming orders', exact: true }), acceptOrder], 'Restaurant workspace');
  try {
    await acceptOrder.click();
    await restaurantOrder.getByText('Updating this order…', { exact: true }).waitFor();
    assert.equal(await acceptOrder.isDisabled(), true);
    assert.equal(await restaurantOrder.getByRole('button', { name: 'Cancel / refund', exact: true }).isDisabled(), true);
  } finally {
    releaseStatusWrite();
  }
  await restaurantOrder.getByRole('alert').filter({ hasText: 'Order update could not be confirmed.' }).waitFor();
  await restaurantOrder.getByRole('button', { name: 'Mark preparing', exact: true }).waitFor({ timeout: 5000 });
  assert.equal(acceptanceWrites, 1);
  await restaurant.unroute(restaurantStatusPath);
  console.log('PASS: restaurant status controls are locked per order until refresh and recover the committed status after a lost response.');
  for (const status of ['preparing', 'ready for pickup']) {
    await restaurant.getByRole('button', { name: `Mark ${status}`, exact: true }).click();
  }
  const driver = await actor('driver', { userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148' });
  await driver.goto(origin + '/driver');
  const goOnline = driver.getByRole('region', { name: 'Your availability' }).getByRole('button', { name: 'Go online', exact: true });
  await goOnline.waitFor();
  await checkWorkspaceLayout(driver, [goOnline], 'Driver workspace');
  assert.ok(await goOnline.evaluate(el => el.getBoundingClientRect().bottom <= window.innerHeight),
    'The availability action fits in the initial phone viewport');
  await goOnline.click();
  assert.equal(await driver.getByRole('navigation', { name: 'Main navigation', exact: true }).getByRole('link', { name: 'Administrator', exact: true }).count(), 0);
  const admin = await actor('admin');
  await admin.goto(origin + '/operations#dispatch');
  const operationsLinks = admin.getByRole('navigation', { name: 'Business management' });
  await operationsLinks.getByRole('link').first().waitFor();
  await checkWorkspaceLayout(admin, await operationsLinks.getByRole('link').all(), 'Administrator Operations');
  console.log('PASS: customer, restaurant, driver and administrator actions fit 320, 390 and 1280px layouts with accessible touch targets.');
  const dispatch = admin.locator('#dispatch article').filter({ has: admin.getByRole('combobox', { name: `Driver for order ${order.id}`, exact: true }) });
  const assignedDriver = dispatch.getByRole('combobox');
  await assignedDriver.waitFor();
  assert.equal(await assignedDriver.inputValue(), '');
  await admin.clock.install({ time: new Date('2026-11-29T00:00:00Z') });
  await admin.clock.pauseAt(new Date('2026-11-29T00:00:01Z'));
  await driver.getByRole('button', { name: 'Claim delivery', exact: true }).click();
  await driver.getByRole('button', { name: 'I’m at the restaurant', exact: true }).waitFor();
  const dispatchRefresh = admin.waitForResponse(r => r.url().endsWith('/api/admin/dispatch') && r.request().method() === 'GET', { timeout: 3000 });
  await dispatch.getByRole('button', { name: 'Refresh assignment values', exact: true }).click();
  assert.ok((await dispatchRefresh).ok(), 'Assignment refresh must request current dispatch data');
  await admin.clock.resume();
  await dispatch.getByText(/driver assigned/).first().waitFor();
  await dispatch.locator(`option[value="${ids.driver}"]:checked`).waitFor({ state: 'attached' });
  const dispatchPath = '**/api/admin/dispatch';
  const dispatchPanel = admin.locator('#dispatch');
  const dispatchAddresses = dispatchPanel.getByRole('region', { name: 'Delivery destination', exact: true });
  await dispatchAddresses.first().waitFor();
  await admin.route(dispatchPath, route => route.fulfill({ status: 403, json: { error: 'Dispatch access changed' } }));
  await dispatch.getByRole('button', { name: 'Refresh assignment values', exact: true }).click();
  await dispatchPanel.getByRole('alert').filter({ hasText: 'Dispatch access changed' }).first().waitFor();
  assert.equal(await dispatchAddresses.count(), 0, 'A denied dispatch refresh must hide cached delivery addresses');
  assert.equal(await assignedDriver.count(), 0, 'A denied dispatch refresh must hide assignment controls');
  await admin.unroute(dispatchPath);
  await admin.clock.fastForward(11000);
  await dispatchAddresses.first().waitFor();
  const mapPanel = dispatchPanel.getByRole('region', { name: 'On-duty driver map' });
  const offlineNotice = mapPanel.getByText('No on-duty locations are currently available.', { exact: true });
  let driverOnline = true;
  let latitude = 35.86;
  await admin.route(dispatchPath, async route => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'x-test-user': ids.admin } });
    assert.ok(response.ok());
    const snapshot = await response.json();
    snapshot.drivers = snapshot.drivers.map(driver => driver.profileId === ids.driver ? {
      ...driver, online: driverOnline, locationStatus: driverOnline ? 'live' : 'offline',
      location: { latitude, longitude: -84.69, accuracyMeters: 8, observedAt: new Date().toISOString() },
    } : driver);
    await route.fulfill({ response, json: snapshot });
  });
  try {
    await admin.clock.fastForward(11000);
    await mapPanel.locator('[data-fixture-map-latitude="35.86"]').waitFor();
    await mapPanel.getByRole('link', { name: 'Open reported location in Google Maps' }).waitFor();
    driverOnline = false;
    await admin.clock.fastForward(11000);
    await offlineNotice.waitFor();
    assert.equal(await mapPanel.locator('[data-fixture-map-latitude]').count(), 0);
    assert.equal(await mapPanel.getByRole('link', { name: 'Open reported location in Google Maps' }).count(), 0);
    driverOnline = true;
    latitude = 35.9;
    await admin.clock.fastForward(11000);
    await mapPanel.locator('[data-fixture-map-latitude="35.9"]').waitFor();
  } finally {
    await admin.unroute(dispatchPath);
  }
  console.log('PASS: configured Dispatch clears the map viewport and coordinate links when the last driver goes offline, and recenters on the next fix. Google Maps was simulated.');
  await assignedDriver.selectOption('');
  await dispatch.getByLabel('Reason for dispatch change').fill('Verify release before pickup');
  const assignment = () => admin.waitForResponse(r => r.url().endsWith(`/api/admin/orders/${order.id}/assignment`) && r.request().method() === 'POST');
  const assignmentPath = `**/api/admin/orders/${order.id}/assignment`;
  let releaseWrites = 0;
  await admin.route(assignmentPath, async route => {
    releaseWrites++;
    const upstream = await route.fetch({ headers: { ...route.request().headers(), 'x-test-user': ids.admin } });
    assert.ok(upstream.ok());
    await route.abort('failed');
  });
  await dispatch.getByRole('button', { name: 'Release assignment', exact: true }).click();
  await dispatch.getByText(/no driver assigned/).first().waitFor();
  assert.equal(releaseWrites, 1);
  await admin.unroute(assignmentPath);
  await assignedDriver.selectOption(ids.driver);
  await dispatch.getByLabel('Reason for dispatch change').fill('Assign eligible driver for delivery');
  const staleAssignment = dispatch.getByText('Assignment changed. Refresh values before another dispatch change.', { exact: true });
  await staleAssignment.waitFor();
  const assignButton = dispatch.getByRole('button', { name: 'Assign driver', exact: true });
  assert.equal(await assignButton.isDisabled(), true);
  await dispatch.getByRole('button', { name: 'Refresh assignment values', exact: true }).click();
  await staleAssignment.waitFor({ state: 'hidden' });
  await assignedDriver.locator('option[value=""]:checked').waitFor({ state: 'attached' });
  await assignedDriver.selectOption(ids.driver);
  await dispatch.getByLabel('Reason for dispatch change').fill('Assign eligible driver for delivery');
  const [assigned] = await Promise.all([assignment(), assignButton.click()]);
  assert.equal((await assigned.json()).driverProfileId, ids.driver);
  await driver.reload();
  await driver.getByRole('button', { name: 'I’m at the restaurant', exact: true }).click();
  await driver.getByRole('button', { name: 'Confirm pickup', exact: true }).click();
  const nav = driver.getByRole('region', { name: 'Navigate to Customer', exact: true });
  const google = new URL(await nav.getByRole('link', { name: 'Google Maps' }).getAttribute('href'));
  const apple = new URL(await nav.getByRole('link', { name: 'Apple Maps' }).getAttribute('href'));
  assert.equal(google.origin + google.pathname, 'https://www.google.com/maps/dir/');
  assert.equal(apple.origin + apple.pathname, 'https://maps.apple.com/');
  assert.equal(google.searchParams.get('destination'), '200 Test Delivery, Rockwood, TN, 37854, USA');
  assert.equal(apple.searchParams.get('daddr'), google.searchParams.get('destination'));
  assert.equal(google.searchParams.get('travelmode'), 'driving');
  assert.equal(apple.searchParams.get('dirflg'), 'd');
  const deliveryLocationPath = `/api/driver/orders/${order.id}/location`;
  let deliveryLocationWrites = 0;
  driver.on('request', request => {
    if (new URL(request.url()).pathname === deliveryLocationPath && request.method() === 'POST') deliveryLocationWrites++;
  });
  await driver.clock.install();
  await driver.getByRole('button', { name: 'Share delivery location', exact: true }).click();
  await driver.waitForFunction(() => typeof window.qaEmitForegroundFix === 'function');
  const emitDeliveryFix = (valid) => driver.evaluate(valid => window.qaEmitForegroundFix({
    coords: { latitude: 35.86, longitude: -84.67, accuracy: 9 },
    timestamp: valid ? Date.now() : NaN,
  }), valid);
  await emitDeliveryFix(false);
  await driver.getByText('Waiting for a fresh, valid GPS fix.', { exact: true }).waitFor();
  await driver.evaluate(() => {
    window.qaEmitForegroundFix({ coords: null, timestamp: Date.now() });
    window.qaEmitForegroundFix({ coords: { latitude: 91, longitude: -84.67, accuracy: 9 }, timestamp: Date.now() });
    window.qaEmitForegroundFix({ coords: { latitude: 35.86, longitude: -84.67, accuracy: 9 }, timestamp: Date.now() - 121000 });
  });
  assert.equal(deliveryLocationWrites, 0);
  const malformedLocation = `**${deliveryLocationPath}`;
  await driver.route(malformedLocation, route => route.fulfill({ json: { accepted: 'false' } }));
  await emitDeliveryFix(true);
  await driver.getByText('Location update could not be sent. Sharing resumes when the connection returns.', { exact: true }).waitFor();
  assert.equal(await driver.getByText(/Last sent/).count(), 0);
  await driver.unroute(malformedLocation);
  await driver.clock.fastForward(16000);
  const locationReceipt = driver.waitForResponse(response => new URL(response.url()).pathname === deliveryLocationPath);
  await emitDeliveryFix(true);
  assert.equal((await (await locationReceipt).json()).accepted, true);
  await driver.getByText(/Last sent/).waitFor();
  assert.equal(deliveryLocationWrites, 2);
  const lastAcceptedPosition = await driver.getByText(/Last sent/).textContent();
  await driver.route(malformedLocation, route => route.fulfill({ json: { accepted: false } }));
  await driver.clock.fastForward(16000);
  await emitDeliveryFix(true);
  await driver.getByText('Waiting for a newer GPS fix.', { exact: true }).waitFor();
  assert.equal(await driver.getByText(/Last sent/).textContent(), lastAcceptedPosition);
  await driver.unroute(malformedLocation);
  await driver.getByRole('button', { name: 'Stop location sharing', exact: true }).click();
  assert.equal(await driver.getByText(/Last sent/).count(), 0);
  await driver.clock.fastForward(16000);
  await emitDeliveryFix(true);
  assert.equal(deliveryLocationWrites, 3, 'Stopping consent also fences a late watcher callback');
  const watches = await driver.evaluate(() => window.qaForegroundWatchStarts);
  await driver.getByRole('button', { name: 'Share delivery location', exact: true }).click();
  await driver.waitForFunction(previous => window.qaForegroundWatchStarts > previous, watches);
  await driver.route(malformedLocation, route => route.fulfill({ status: 403, json: { error: 'Assignment access changed' } }));
  await driver.clock.fastForward(16000);
  await emitDeliveryFix(true);
  await driver.getByText(/Location sharing stopped. Check your sign-in and current assignment/).waitFor();
  await driver.getByRole('button', { name: 'Share delivery location', exact: true }).waitFor();
  await driver.waitForFunction(() => window.qaClearedForegroundWatch > 0);
  assert.equal(await driver.getByText(/Last sent/).count(), 0);
  await driver.unroute(malformedLocation);
  await driver.clock.fastForward(16000);
  await emitDeliveryFix(true); // A queued callback from the old watch is ignored.
  assert.equal(deliveryLocationWrites, 4);
  await driver.clock.setSystemTime(Date.now());
  await customer.reload();
  const tracking = customer.getByRole('region', { name: 'Delivery tracking', exact: true });
  const mapLink = tracking.getByRole('link', { name: "View driver's reported location", exact: true });
  const refreshTracking = tracking.getByRole('button', { name: 'Refresh tracking', exact: true });
  await mapLink.waitFor();
  const trackingPath = `**/api/orders/${order.id}/tracking`;
  await customer.route(trackingPath, route => route.fulfill({ status: 403, json: { error: 'Tracking access changed' } }));
  await refreshTracking.click();
  await tracking.getByRole('alert').waitFor();
  assert.equal(await mapLink.count(), 0, 'A denied tracking refresh must remove the cached location link');
  assert.equal(await tracking.getByText(/^Driver:/).count(), 0, 'A denied tracking refresh must hide the previous courier');
  await customer.unroute(trackingPath);
  await refreshTracking.click();
  await mapLink.waitFor();
  // A cutoff closes order intake without trapping an already collected order.
  process.env.ROCOEATS_ORDERING_ENABLED = 'false';
  const closedCommerce = await api('customer', '/commerce/config');
  assert.equal(closedCommerce.publicOrderingEnabled, false);
  assert.equal(closedCommerce.privateTestOrderingEnabled, false);
  const generateCode = async () => {
    const response = customer.waitForResponse(r => r.url().endsWith('/delivery-code'));
    await customer.getByRole('button', { name: 'Generate handoff code', exact: true }).click();
    return (await response).json();
  };
  await customer.clock.install();
  const original = await generateCode();
  const originalCode = customer.getByText(original.code, { exact: true });
  await originalCode.waitFor();
  const remaining = await customer.evaluate(deadline => Date.parse(deadline) - Date.now(), original.expiresAt);
  await customer.clock.fastForward(remaining + 1000);
  const expiredCode = customer.getByText(/^This handoff code has expired\./);
  await expiredCode.waitFor();
  assert.equal(await originalCode.count(), 0);
  await customer.clock.setSystemTime(Date.now());
  const { code } = await generateCode();
  await customer.getByText(code, { exact: true }).waitFor();
  assert.equal(await expiredCode.count(), 0);
  const handoffPath = `**/api/driver/orders/${order.id}/deliver`;
  let handoffWrites = 0;
  await driver.route(handoffPath, async route => {
    handoffWrites++;
    const upstream = await route.fetch({ headers: { ...route.request().headers(), 'x-test-user': ids.driver } });
    assert.ok(upstream.ok());
    await route.abort('failed');
  });
  await driver.getByLabel('Customer handoff code', { exact: true }).fill(code);
  await driver.getByRole('button', { name: 'Confirm delivery with code', exact: true }).click();
  await driver.getByText(`Order ${order.id} · delivered`, { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(handoffWrites, 1);
  process.env.ROCOEATS_ORDERING_ENABLED = 'true';
  await driver.unroute(handoffPath);
  console.log('PASS: with both ordering gates closed, a lost handoff response recovers the committed delivery with one submission.');
  assert.equal(await driver.getByRole('region', { name: 'Navigate to Customer', exact: true }).count(), 0);
  assert.equal(await driver.getByText(/200 Test Delivery/).count(), 0);
  const proofPath = `${origin}/api/orders/${order.id}/delivery-proof`;
  const proofReads = [];
  let receiptReadStatus = 401;
  await customer.route(proofPath, route => {
    assert.equal(route.request().method(), 'GET');
    const renewed = route.request().headers().authorization === 'Bearer qa-refreshed-token';
    proofReads.push(renewed);
    return receiptReadStatus === 403 || (receiptReadStatus === 401 && !renewed)
      ? route.fulfill({ status: receiptReadStatus, json: { error: 'Receipt fixture access check' } })
      : route.fallback();
  });
  await customer.reload();
  await customer.getByRole('heading', { name: 'Delivery receipt', exact: true }).waitFor();
  const receipt = customer.getByText(/Delivery confirmed by customer code at/);
  await receipt.waitFor();
  assert.deepEqual(proofReads, [false, true]);
  receiptReadStatus = 403;
  await customer.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await customer.getByRole('alert').filter({ hasText: 'Unable to load delivery receipt.' }).waitFor();
  assert.equal(await receipt.count(), 0, 'A denied refresh must hide the cached receipt');
  assert.equal(proofReads.at(-1), false, 'A forbidden receipt does not renew the session');
  receiptReadStatus = 200;
  await customer.getByRole('button', { name: 'Retry delivery receipt', exact: true }).click();
  await receipt.waitFor();
  await customer.unroute(proofPath);
  const delivered = await api('customer', `/orders/${order.id}`);
  assert.equal(delivered.status, 'delivered');
  assert.equal(delivered.paymentStatus, 'succeeded');
  const ledger = await api('admin', `/admin/ledger?orderId=${order.id}`);
  assert.equal(ledger.balanced, true);
  assert.equal(Number(ledger.missingPaymentBaselines), 0);
  assert.ok(ledger.journals.length >= 2);
  const payouts = (await api('admin', '/admin/payouts')).filter(p => p.orderId === order.id);
  assert.equal(payouts.length, 2);
  assert.equal(payouts.find(p => p.kind === 'driver').recipientProfileId, ids.driver);
  assert.equal(payouts.find(p => p.kind === 'driver').amountCents, 699);
  assert.equal(payouts.find(p => p.kind === 'restaurant').amountCents, 1035);
  for (const journal of ledger.journals) assert.equal(journal.lines.reduce((sum, line) => sum + line.amountCents, 0), 0);
  for (const [role, scheme] of [['driver', 'rocoeats-driver'], ['restaurant', 'rocoeats']]) {
    const page = await actor(role);
    await page.goto(origin + '/earnings');
    const returnLink = page.getByRole('link', { name: 'Return to mobile app', exact: true });
    await returnLink.waitFor();
    assert.equal(await returnLink.getAttribute('href'), `${scheme}://earnings`);
    await page.getByText(`Order ${order.id}`, { exact: true }).waitFor();
  }
  await admin.goto(origin + '/admin');
  await admin.getByRole('button', { name: 'Menu', exact: true }).click();
  await admin.getByRole('navigation', { name: 'Main navigation', exact: true }).getByRole('link', { name: 'Driver', exact: true }).click();
  await admin.getByText(/Administrator delivery workspace/).waitFor();
  await admin.getByRole('button', { name: 'Menu', exact: true }).click();
  await admin.getByRole('navigation', { name: 'Main navigation', exact: true }).getByRole('link', { name: 'Administrator', exact: true }).click();
  await admin.getByRole('heading', { name: 'Your business dashboard.', exact: true }).waitFor();
  assert.equal((await api('admin', '/profiles/me')).role, 'admin');
  for (const role of ['customer', 'restaurant', 'driver']) {
    const denied = await fetch(origin + '/api/admin/dispatch', { headers: { 'x-test-user': ids[role] } });
    assert.equal(denied.status, 403);
  }
  await admin.goto(origin + '/operations');
  const inspection = admin.getByRole('region', { name: 'Inspect saved Stripe TEST payment' });
  const verificationPath = `/api/admin/orders/${order.id}/payment-verification`;
  const previewPath = `/api/admin/orders/${order.id}/payment-reconciliation-preview`;
  const reviewReads = [];
  const captureReview = request => {
    if ([verificationPath, previewPath, '/reconcile-payment'].some(path => request.url().includes(path))) reviewReads.push(request.method());
  };
  admin.on('request', captureReview);
  await admin.locator('#orders article').filter({ hasText: order.id }).getByRole('link', { name: 'Inspect saved payment' }).click();
  await inspection.getByText('No Stripe TEST payment is saved for this order.').waitFor();
  await inspection.getByRole('button', { name: 'Close inspection' }).click();
  await inspection.getByRole('region', { name: 'Saved payment evidence' }).waitFor({ state: 'hidden' });
  let recorded = false;
  const otherOrder = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
  let savedEvidenceOrderId = otherOrder;
  const previewEvidence = route => route.fulfill({ json: {
    orderId: savedEvidenceOrderId,
    payment: { paymentIntentId: 'pi_browser_fixture', amountCents: 1919, currency: 'USD', status: 'succeeded' },
    charges: recorded ? [{
      chargeId: 'ch_browser_fixture', balanceTransactionId: 'txn_browser_fixture', amountCents: 1919,
      feeCents: 86, netCents: 1833, currency: 'usd', recordedAt: '2026-11-30T00:00:00Z',
      feeJournal: { id: 'provider_fee:txn_browser_fixture', amountCents: 86, postedAt: '2026-11-30T00:00:00Z' },
    }] : [],
  } });
  await admin.route(`**${verificationPath}`, previewEvidence);
  await inspection.getByLabel('Payment verification order ID').fill(order.id);
  await inspection.getByRole('button', { name: 'Inspect saved payment' }).click();
  await inspection.getByRole('alert').filter({ hasText: 'Saved payment evidence did not confirm the selected order.' }).waitFor();
  assert.equal(await inspection.getByText('pi_browser_fixture', { exact: true }).count(), 0);
  savedEvidenceOrderId = order.id;
  await inspection.getByRole('button', { name: 'Retry saved payment evidence', exact: true }).click();
  await inspection.getByText('No Stripe charge or balance transaction has been recorded for this order.').waitFor();
  assert.deepEqual(reviewReads, ['GET', 'GET', 'GET']);
  let previewOrderId = otherOrder;
  let previewPaymentIntentId = 'pi_browser_fixture';
  const previewProvider = route => route.fulfill({ json: {
    orderId: previewOrderId, paymentIntentId: previewPaymentIntentId, currency: 'usd',
    chargeId: 'ch_browser_fixture', balanceTransactionId: 'txn_browser_fixture',
    amountCents: 1919, feeCents: 86, netCents: 1833,
  } });
  await admin.route(`**${previewPath}`, previewProvider);
  const mismatchedPreview = inspection.getByRole('alert').filter({ hasText: 'Stripe TEST evidence did not match the selected order and saved payment.' });
  await inspection.getByRole('button', { name: 'Verify Stripe TEST charge', exact: true }).click();
  await mismatchedPreview.waitFor();
  assert.equal(await inspection.getByText('ch_browser_fixture', { exact: true }).count(), 0);
  previewOrderId = order.id;
  previewPaymentIntentId = 'pi_other_browser_fixture';
  await inspection.getByRole('button', { name: 'Verify Stripe TEST charge', exact: true }).click();
  await mismatchedPreview.waitFor();
  assert.equal(await inspection.getByText('ch_browser_fixture', { exact: true }).count(), 0);
  previewPaymentIntentId = 'pi_browser_fixture';
  await inspection.getByRole('button', { name: 'Verify Stripe TEST charge', exact: true }).click();
  await inspection.getByText('Stripe confirmed the balance transaction source matches the paid charge. The balance is available.').waitFor();
  await inspection.getByText('Recording these amounts requires separate approval.').waitFor();
  assert.deepEqual(reviewReads, ['GET', 'GET', 'GET', 'GET', 'GET', 'GET']);
  assert.equal(recorded, false);
  await admin.unroute(`**${previewPath}`, previewProvider);
  const mobileViewport = admin.viewportSize();
  await admin.setViewportSize({ width: 1280, height: 900 });
  const ledgerPanel = admin.getByRole('heading', { name: 'Operational ledger' }).locator('..');
  const orderFilter = ledgerPanel.getByLabel('Filter by order ID', { exact: true });
  const waitForLedger = orderId => admin.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/admin/ledger' && url.searchParams.get('orderId') === orderId;
  });
  const applyLedgerFilter = async orderId => {
    await orderFilter.fill(orderId);
    const reply = waitForLedger(orderId);
    await ledgerPanel.getByRole('button', { name: 'Apply filter', exact: true }).click();
    return reply;
  };
  const allOrders = await api('admin', '/admin/ledger?limit=20');
  assert.ok(allOrders.journals.length > 0);
  assert.ok(allOrders.journals.every(journal => journal.orderId === order.id));
  const filteredLedger = await applyLedgerFilter(order.id);
  assert.ok(filteredLedger.ok());
  assert.equal(filteredLedger.headers()['cache-control'], 'no-store');
  const filtered = await filteredLedger.json();
  assert.equal(filtered.scope.orderId, order.id);
  assert.deepEqual(filtered.journals, allOrders.journals);
  assert.deepEqual(filtered.balances, allOrders.balances);
  assert.equal(filtered.missingPaymentBaselines, '0');
  await ledgerPanel.getByText(/Trial balance is balanced/).waitFor();
  assert.equal(await ledgerPanel.getByText(`Showing journals for order ${order.id}.`, { exact: true }).count(), 1,
    'The ledger must show the applied order even when the all-orders and filtered results are identical');
  const unknownOrderId = 'ffffffff-ffff-4fff-afff-ffffffffffff';
  const emptyLedger = await applyLedgerFilter(unknownOrderId);
  assert.ok(emptyLedger.ok());
  assert.equal((await emptyLedger.json()).scope.orderId, unknownOrderId);
  await ledgerPanel.getByText(`Showing journals for order ${unknownOrderId}.`, { exact: true }).waitFor();
  await ledgerPanel.getByText('No journals match this filter.', { exact: true }).waitFor();
  assert.equal(await ledgerPanel.getByText(/Trial balance is balanced/).count(), 0);
  const clearedLedger = waitForLedger(null);
  await ledgerPanel.getByRole('button', { name: 'Clear filter', exact: true }).click();
  const cleared = await clearedLedger;
  assert.ok(cleared.ok());
  assert.equal((await cleared.json()).scope.orderId, null);
  await ledgerPanel.getByText('Showing journals for all orders.', { exact: true }).waitFor();
  assert.equal(await orderFilter.inputValue(), '');
  await admin.setViewportSize(mobileViewport);
  assert.ok((await applyLedgerFilter(order.id)).ok());
  await ledgerPanel.getByText(`Showing journals for order ${order.id}.`, { exact: true }).waitFor();
  const ledgerPath = '**/api/admin/ledger?*';
  const refreshLedgerButton = ledgerPanel.getByRole('button', { name: 'Refresh', exact: true });
  const renewalStart = await admin.evaluate(() => window.qaTokenRefreshes ?? 0);
  const renewedReads = [];
  await admin.route(ledgerPath, route => {
    const request = route.request();
    assert.equal(request.method(), 'GET');
    assert.equal(new URL(request.url()).searchParams.get('orderId'), order.id);
    const renewed = request.headers().authorization === 'Bearer qa-refreshed-token';
    renewedReads.push(renewed);
    return renewed ? route.fallback() : route.fulfill({ status: 401, json: { error: 'Ledger session expired' } });
  });
  const authorizedLedger = admin.waitForResponse(response => response.ok() &&
    response.url().includes('/api/admin/ledger?') && response.request().headers().authorization === 'Bearer qa-refreshed-token');
  await refreshLedgerButton.click();
  await authorizedLedger;
  assert.deepEqual(renewedReads, [false, true]);
  assert.equal(await admin.evaluate(() => window.qaTokenRefreshes ?? 0), renewalStart + 1);
  await admin.unroute(ledgerPath);
  let deniedLedgerReads = 0;
  await admin.route(ledgerPath, route => {
    deniedLedgerReads++;
    return route.fulfill({ status: 403, json: { error: 'Ledger access denied' } });
  });
  await refreshLedgerButton.click();
  await ledgerPanel.getByRole('alert').filter({ hasText: 'Ledger access denied' }).waitFor();
  assert.equal(await ledgerPanel.getByText(/Showing journals for order/).count(), 0);
  assert.equal(await ledgerPanel.getByRole('table').count(), 0);
  assert.equal(deniedLedgerReads, 1);
  assert.equal(await admin.evaluate(() => window.qaTokenRefreshes ?? 0), renewalStart + 1, 'A forbidden ledger read must not renew the session');
  await admin.unroute(ledgerPath);
  await refreshLedgerButton.click();
  await ledgerPanel.getByText(`Showing journals for order ${order.id}.`, { exact: true }).waitFor();
  console.log('PASS: operational ledger confirms the server-applied scope at desktop and phone widths. A denied refresh removes the report, and an authorized refresh restores the same scope.');
  await verifyOperationsRefresh({ actor, api, origin, orderId: order.id });
  const reconciliationPath = `/api/admin/orders/${order.id}/reconcile-payment`;
  const simulateRecording = route => {
    assert.equal(route.request().method(), 'POST');
    assert.deepEqual(route.request().postDataJSON(), { reason: 'Verify the fixture charge and fee' });
    recorded = true;
    return route.abort('failed');
  };
  await admin.route(`**${reconciliationPath}`, simulateRecording);
  await admin.bringToFront();
  const orderCard = admin.locator('#orders article').filter({ hasText: order.id });
  await orderCard.getByLabel('Review reason', { exact: true }).fill('Verify the fixture charge and fee');
  const reconcileCharge = orderCard.getByRole('button', { name: 'Reconcile Stripe test charge' });
  await reconcileCharge.click({ trial: true });
  const [refreshedLedger] = await Promise.all([waitForLedger(order.id), reconcileCharge.click()]);
  assert.ok(refreshedLedger.ok());
  await orderCard.getByRole('alert').filter({ hasText: 'Review the saved payment evidence and ledger before retrying.' }).waitFor();
  await inspection.getByText('pi_browser_fixture', { exact: true }).waitFor();
  const recordedEvidence = inspection.getByText('Recorded gross, fee and net (USD)', { exact: true }).locator('..');
  for (const text of ['ch_browser_fixture', 'txn_browser_fixture', 'provider_fee:txn_browser_fixture', '$19.19 gross · $0.86 fee · $18.33 net']) {
    await recordedEvidence.getByText(text, { exact: true }).waitFor();
  }
  assert.deepEqual(reviewReads, ['GET', 'GET', 'GET', 'GET', 'GET', 'GET', 'POST', 'GET']);
  console.log('PASS: an ambiguous reconciliation response refreshes saved charge evidence and the scoped ledger without a second write. Provider recording is simulated.');
  await admin.unroute(`**${reconciliationPath}`, simulateRecording);
  await admin.unroute(`**${verificationPath}`, previewEvidence);
  admin.off('request', captureReview);
  await inspection.getByRole('button', { name: 'Close inspection' }).click();
  await admin.getByText('Test payouts are disabled. Earnings remain recorded; no transfers can be started.', {exact:true}).waitFor();
  await admin.getByRole('button', {name:'Transfer test earnings',exact:true}).first().waitFor();
  for(const button of await admin.getByRole('button', {name:'Transfer test earnings',exact:true}).all()) assert.equal(await button.isDisabled(),true);
  for (const [index, page] of pages.entries()) {
    if (page.isClosed()) continue;
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `No mobile overflow for actor ${index}`);
    await page.screenshot({ path: path.join(web, `workflow-${index}.png`), fullPage: true });
    for (const link of await page.getByRole('navigation', { name: 'Main navigation', exact: true }).getByRole('link').all()) {
      const box = await link.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= 390, 'Workspace navigation stays visible on phones');
    }
  }
  const guest = await actor('guest');
  await guest.goto(origin);
  await guest.getByRole('link', { name: 'Order as Guest', exact: true }).click();
  await guest.getByRole('link', { name: 'View menu' }).click();
  await guest.getByLabel('Green beans (+$1.50)', { exact: true }).check();
  await guest.locator('.roco-menu-item').filter({ has: guest.locator('strong', { hasText: /^Local supper$/ }) }).getByRole('button', { name: 'Add to cart', exact: true }).click();
  await guest.getByRole('link', { name: 'Cart (1)', exact: true }).click();
  await guest.getByLabel('Your name', { exact: true }).fill('Browser guest');
  await guest.getByLabel('Receipt email', { exact: true }).fill('browser@example.test');
  await guest.getByLabel('Delivery phone', { exact: true }).fill('8655550100');
  await guest.getByRole('button', { name: 'Continue as Guest', exact: true }).click();
  await guest.getByRole('heading', { name: 'Review your delivery.', exact: true }).waitFor();
  const availabilityUrl = origin + `/restaurants/${ids.business}`;
  const settings = { acceptingOrders: false, hours: Array.from({ length: 7 }, (_, weekday) => ({ weekday, isClosed: false, openTime: '00:00', closeTime: '24:00' })) };
  await api('restaurant', '/restaurants/me/availability/settings', 'PUT', settings);
  const quoteAddress = (await api('customer', '/addresses/me'))[0].id;
  const availabilityQuote = () => fetch(origin + '/api/orders/quote', { method: 'POST', headers: { 'x-test-user': ids.customer, 'content-type': 'application/json' }, body: JSON.stringify({ restaurantId: ids.business, addressId: quoteAddress, tipCents: 0, items: [{ menuItemId: ids.fries, quantity: 1, modifiers: {} }] }) });
  const pausedQuote = await availabilityQuote();
  assert.equal(pausedQuote.status, 409);
  assert.match((await pausedQuote.json()).error, /paused order acceptance/);
  await guest.goto(availabilityUrl);
  await guest.getByText('This restaurant has paused new orders.', { exact: true }).waitFor();
  await guest.getByText('Weekly hours (America/New_York)', { exact: true }).click();
  await guest.getByText('Sunday', { exact: true }).waitFor();
  await api('restaurant', '/restaurants/me/availability/settings', 'PUT', { ...settings, acceptingOrders: true, hours: settings.hours.map(h => ({ ...h, isClosed: true })) });
  await guest.reload();
  await guest.getByText('This restaurant is outside its ordering hours.', { exact: true }).waitFor();
  const closedQuote = await availabilityQuote();
  assert.equal(closedQuote.status, 409);
  assert.match((await closedQuote.json()).error, /closed.*Eastern/);
  await api('restaurant', '/restaurants/me/availability/settings', 'PUT', { ...settings, acceptingOrders: true });
  const availabilityApi = '**/api/restaurants/*/availability';
  await guest.route(availabilityApi, route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Intentional availability outage' }) }));
  await guest.reload();
  await guest.getByRole('alert').filter({ hasText: 'Availability could not be checked.' }).waitFor();
  await guest.unroute(availabilityApi);
  await guest.getByRole('button', { name: 'Retry availability', exact: true }).click();
  await guest.getByText('This restaurant is within its ordering hours.', { exact: true }).waitFor();
  await verifyMenuEditor({ restaurant, customer, api, origin, ids });
  await verifyMenuCategories({ restaurant, api, ids });
  await verifyGuestService({ actor, api, origin, ids });
  await verifyPublicInformation({ actor, origin });
  assert.deepEqual(unexpectedMapsRequests, [], "All Maps traffic must stay inside the fixture");
  assert.deepEqual(browserErrors, []);
  console.log(`PASS: local website/API/PGlite delivery: checkout, simulator payment, restaurant preparation, driver claim, dispatch refresh/release/reassignment, pickup, customer-code handoff, receipt, balanced ledger and both earnings records. Clerk and payment were simulated. Screenshots: ${web}`);
  console.log('PASS: live restaurant hours, paused/closed status, weekly hours and availability outage recovery. Only the outage response was intercepted.');
  }
  }
  assert.deepEqual(unexpectedMapsRequests, [], "All Maps traffic must stay inside the fixture");
  assert.deepEqual(browserErrors, []);
} catch (error) {
  console.error('Website workflow failed. Local artifacts:', web);
  console.error('Local fixture page errors:', browserErrors);
  for (const [index, page] of pages.entries()) {
    if (page.isClosed()) continue;
    console.error(`Actor ${index} at ${page.url()}:`, (await page.locator('body').innerText()).slice(-6000));
    await page.screenshot({ path: path.join(web, `failure-${index}.png`), fullPage: true }).catch(() => {});
  }
  throw error;
} finally {
  await browser?.close();
  await server?.close();
  await rm(backend, { recursive: true, force: true });
}
