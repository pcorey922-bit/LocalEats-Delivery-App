import {test} from 'node:test';import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';import {nativeStagingEnvironment,assertNativeStagingReadiness} from './prepare-native-staging.mjs';
import {verifyNativeStaging} from './verify-native-staging.mjs';
const valid={apiOrigin:'https://localeats-delivery-app.onrender.com',clerkPublishableKey:'pk_test_'+Buffer.from('qa.clerk.accounts.dev$').toString('base64')};
test('native staging admits only approved HTTPS and public development configuration',()=>{
 const env=nativeStagingEnvironment(valid);assert.equal(env.VITE_API_ORIGIN,valid.apiOrigin);assert.equal(Object.keys(env).some(k=>/SECRET|PASSWORD|DATABASE/.test(k)),false);
 for(const patch of [{apiOrigin:'https://rocoeats.com'},{apiOrigin:'http://localhost'},{clerkPublishableKey:'sk_test_secret'},{clerkPublishableKey:'pk_live_qa'},{STRIPE_SECRET_KEY:'sk_test_qa'}])assert.throws(()=>nativeStagingEnvironment({...valid,...patch}));
});
test('committed native configuration contains exactly safe public settings',async()=>{nativeStagingEnvironment(JSON.parse(await readFile(new URL('../config/native-staging.json',import.meta.url),'utf8')));});
const closedMobile={nativeProtocolVersion:1,notificationDeviceStatusVersion:1,privateTestStaging:true,orderingEnabled:false,publicOrderingEnabled:false,privateTestOrderingEnabled:false,liveChargesEnabled:false,clerkPublishableKey:valid.clerkPublishableKey,nativeAppReturnSchemes:{customer:'rocoeats',driver:'rocoeats-driver'}};
test('signed app preflight requires explicit closed gates and the selected app callback',()=>{
 const state=closedMobile;
 assert.throws(()=>assertNativeStagingReadiness({...state,notificationDeviceStatusVersion:undefined},valid),/Deploy notification/);
 assertNativeStagingReadiness(state,valid);
 for(const key of ['orderingEnabled','publicOrderingEnabled','privateTestOrderingEnabled','liveChargesEnabled']){
  for(const value of [undefined,null,0,'false',true])assert.throws(()=>assertNativeStagingReadiness({...state,[key]:value},valid));
 }
 assert.throws(()=>assertNativeStagingReadiness({...state,nativeAppReturnSchemes:undefined},valid,'driver'),/Deploy/);
 assert.throws(()=>assertNativeStagingReadiness({...state,nativeAppReturnSchemes:{driver:'rocoeats'}},valid,'driver'),/Deploy/);
 assert.throws(()=>assertNativeStagingReadiness({...state,nativeAppReturnSchemes:{customer:'rocoeats-driver'}},valid),/Deploy/);
 assertNativeStagingReadiness(state,valid,'driver');
});

const revision = 'a'.repeat(40);
const otherRevision = 'b'.repeat(40);
const health = {database:true,providerConfigured:true,liveChargesEnabled:false,testPayoutsEnabled:false,geographicDelivery:{municipalEnforcementEnabled:false}};
const mobilePath = '/api/mobile/readiness';
function backend({ first = revision, last = revision, readiness = health, wrongCors = false, omittedCorsHeader = false, readinessStatus = 200 } = {}) {
 let revisionChecks = 0;
 const calls = [];
 return { calls, async fetcher(url, options) {
  const { pathname, origin } = new URL(url);
  assert.equal(origin, valid.apiOrigin);
  assert.equal(options.redirect, 'error');
  calls.push([pathname, options.method ?? 'GET']);
  if (pathname === '/livez') return Response.json({alive:true,revision:revisionChecks++ ? last : first});
  if (pathname === '/readyz') return Response.json(readiness, {status:readinessStatus});
  assert.equal(pathname, mobilePath);
  if (options.method === 'OPTIONS') return new Response(null, {status:204,headers:wrongCors ? {} : {
   'access-control-allow-origin':options.headers.Origin,
   'access-control-allow-headers':omittedCorsHeader ? 'Authorization' : 'Authorization, X-RoCoEats-Guest-Token',
  }});
  return Response.json(closedMobile);
 } };
}

test('native preflight records the approved backend and uses read-only requests', async () => {
 const fixture = backend();
 assert.deepEqual(await verifyNativeStaging(valid, revision, 'driver', fixture.fetcher), {backendRevision:revision,apiOrigin:valid.apiOrigin,audience:'driver'});
 assert.deepEqual(fixture.calls, [['/livez','GET'],['/readyz','GET'],[mobilePath,'GET'],[mobilePath,'OPTIONS'],[mobilePath,'OPTIONS'],['/livez','GET']]);
 await assert.doesNotReject(verifyNativeStaging(valid, revision, 'customer', backend({readinessStatus:503}).fetcher));
});

test('native preflight fails closed for missing revision, backend changes and missing or open public gates', async () => {
 const fixture = backend();
 for (const supplied of [undefined, '', 'abc1234']) await assert.rejects(verifyNativeStaging(valid, supplied, 'customer', fixture.fetcher), /full approved/);
 assert.equal(fixture.calls.length, 0);
 for (const patch of [{first:otherRevision},{last:otherRevision}]) {
  await assert.rejects(verifyNativeStaging(valid, revision, 'driver', backend(patch).fetcher), /approved backend revision/);
 }
 for (const patch of [{database:false},{providerConfigured:false},{liveChargesEnabled:true},{testPayoutsEnabled:true},{testPayoutsEnabled:undefined},{geographicDelivery:{municipalEnforcementEnabled:true}},{geographicDelivery:undefined}]) {
  await assert.rejects(verifyNativeStaging(valid, revision, 'driver', backend({readiness:{...health,...patch}}).fetcher), /closed charge, payout and municipal gates/);
 }
 await assert.rejects(verifyNativeStaging(valid, revision, 'driver', backend({wrongCors:true}).fetcher), /Native CORS/);
 await assert.rejects(verifyNativeStaging(valid, revision, 'driver', backend({omittedCorsHeader:true}).fetcher), /Native CORS/);
});
