import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function verifyDriverOnboarding({ actor, api, origin, ids, expireDriverConnection }) {
  const request = (path, method = 'GET', body, subject = ids.applicant) => fetch(origin + '/api' + path, {
    method,
    headers: { 'x-test-user': subject, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const denied = async (path, method, body) => assert.equal((await request(path, method, body)).status, 403, path);
  assert.equal((await request('/profiles/me', 'POST', { role: 'driver', displayName: 'Outside invitation list' }, 'user_NotInvited')).status, 403);

  const signedOut = await actor(null, { viewport: { width: 320, height: 700 } });
  for (const route of ['/sign-in', '/sign-up']) {
    await signedOut.goto(origin + route);
    const panel = signedOut.locator('.portal-auth-backdrop');
    await panel.waitFor();
    assert.equal(await panel.evaluate(el => {
      const { backgroundImage, backgroundColor } = getComputedStyle(el);
      return backgroundImage.includes('rgb(29, 45, 67)') && backgroundColor !== 'rgb(37, 67, 55)';
    }), true);
    assert.equal(await signedOut.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  await signedOut.close();

  const page = await actor('applicant', {
    userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36',
  });
  const protectedReads = [];
  page.on('request', req => {
    if (/\/api\/driver\/(offers|deliveries)$/.test(req.url())) protectedReads.push(req.url());
  });
  await page.clock.install();
  await page.goto(origin + '/account/setup');
  await page.getByRole('link', { name: 'Set up as a driver', exact: true }).click();
  await page.waitForURL(origin + '/driver');
  const form = page.locator('.roco-driver-application form');
  await form.waitFor();
  const values = {
    phone: '+1 865 555 0115',
    vehicleMake: 'Toyota',
    vehicleModel: 'Corolla',
    vehicleYear: '2022',
    licenseState: 'tn',
    licenseExpiresOn: '2035-12-31',
  };
  for (const [name, value] of Object.entries(values)) await form.locator(`[name="${name}"]`).fill(value);
  const boxes = form.getByRole('checkbox');
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  const assertDraft = async () => {
    for (const [name, value] of Object.entries(values)) assert.equal(await form.locator(`[name="${name}"]`).inputValue(), value);
    for (const box of await boxes.all()) assert.equal(await box.isChecked(), true);
  };

  await page.getByText(/Deliveries and offers become available after your driver application is approved/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Go online', exact: true }).isDisabled(), true);
  assert.equal(await form.locator('[name="phone"]').evaluate(el => getComputedStyle(el).fontSize), '16px');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await denied('/driver/deliveries');
  await denied('/driver/offers');
  await denied('/driver/availability', 'PUT', { available: true });
  await denied('/driver/heartbeat', 'POST', {});
  await denied('/driver/location', 'POST', {});
  await denied('/admin/dispatch');

  const refreshAvailability = page.waitForResponse(r => r.url().endsWith('/api/driver/availability'));
  await page.clock.runFor(16000);
  assert.equal((await refreshAvailability).status(), 200);
  assert.deepEqual(protectedReads, []);
  const setAuthReady = ready => page.evaluate(({ ready, id }) => {
    window.qaAuthReady = ready;
    window.qaUserId = ready ? id : undefined;
    window.dispatchEvent(new Event('qa-auth-change'));
  }, { ready, id: ids.applicant });
  await setAuthReady(false);
  await form.waitFor({ state: 'hidden' });
  await setAuthReady(true);
  await form.waitFor();
  await assertDraft();

  const applicationPath = '**/api/driver/application';
  const profilePath = '**/api/profiles/me';
  for (const status of [401, 403, 503]) {
    await page.clock.fastForward(16000);
    await page.route(applicationPath, route => route.fulfill({ status, json: { error: 'Simulated refresh interruption' } }));
    await page.route(profilePath, route => route.fulfill({ status, json: { error: 'Simulated profile interruption' } }));
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await page.clock.runFor(3500);
    await page.getByText('Application status could not refresh. Your entries are still here.').waitFor();
    await page.getByText(status === 401 ? /ACCOUNT_401/ : status === 403 ? /ACCOUNT_403/ : /Could not load account information/).waitFor();
    await assertDraft();
    await page.unroute(applicationPath);
    await page.unroute(profilePath);
    await page.getByRole('button', { name: 'Retry application status' }).click();
    await page.getByText('Tell us about your vehicle and delivery eligibility.').waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await page.getByRole('heading', { name: 'Your availability' }).waitFor();
  }

  await page.route(applicationPath, route => route.request().method() === 'PUT'
    ? route.fulfill({ json: { status: 'pending' } }) : route.fallback());
  await form.getByRole('button', { name: 'Submit for review' }).click();
  await page.getByText('Submission could not be confirmed. Your entries are still here. Try submitting again.').waitFor();
  await assertDraft();
  assert.equal(await api('applicant', '/driver/application'), null);
  await page.unroute(applicationPath);

  let writes = 0;
  let submittedBody;
  await page.route(applicationPath, async route => {
    if (route.request().method() !== 'PUT') {
      await route.fallback();
      return;
    }
    writes++;
    submittedBody = route.request().postDataJSON();
    await delay(200);
    // Commit once, then lose the response between the API and phone.
    const submitted = await route.fetch({ headers: { ...route.request().headers(), 'x-test-user': ids.applicant } });
    assert.equal(submitted.status(), 200);
    await route.abort();
  });
  await form.evaluate(el => {
    el.requestSubmit();
    el.requestSubmit();
  });
  await page.getByText('Submission could not be confirmed. Your entries are still here. Try submitting again.').waitFor();
  assert.equal(writes, 1);
  await assertDraft();
  await page.unroute(applicationPath);
  await form.getByRole('button', { name: 'Submit for review' }).click();
  await page.getByText('Application status: pending', { exact: true }).waitFor();
  const saved = await api('applicant', '/driver/application');
  assert.equal(saved.version, 1);
  assert.equal(saved.licenseState, 'TN');
  assert.equal(saved.eligibilityAttested && saved.insuranceAttested, true);
  await denied('/driver/deliveries');
  await denied('/driver/offers');
  const reviewPath = `/admin/driver-applications/${saved.profileId}/review`;
  const review = {
    version: saved.version, approved: true, identityChecked: true, screeningChecked: true,
    insuranceChecked: true, note: 'Synthetic identity, license, screening and insurance verified.',
  };
  await denied(reviewPath, 'POST', review);
  assert.equal((await request(reviewPath, 'POST', { ...review, insuranceChecked: false }, ids.admin)).status, 400);
  const accessPath = `/admin/drivers/${saved.profileId}/approval`;
  await denied(accessPath, 'PATCH', { approved: true });
  const pendingGrant = await request(accessPath, 'PATCH', { approved: true }, ids.admin);
  assert.equal(pendingGrant.status, 409);
  assert.deepEqual(await pendingGrant.json(), { error: 'Review and approve the driver application first' });

  const admin = await actor('admin');
  await admin.goto(origin + '/operations#drivers');
  const dispatchAccess = admin.getByRole('region', { name: 'Driver dispatch access' });
  const accessRow = dispatchAccess.getByRole('article').filter({ has: admin.getByText('Browser tester', { exact: true }) });
  await accessRow.getByText(/Application pending review/).waitFor();
  assert.equal(await accessRow.getByRole('button').count(), 0);
  await accessRow.getByRole('link', { name: 'Review application' }).click();
  await admin.waitForURL(origin + '/operations#driver-application-' + saved.profileId);
  const card = admin.getByRole('article').filter({ has: admin.getByRole('heading', { name: 'Browser tester · pending', exact: true }) });
  await card.waitFor();
  const approve = card.getByRole('button', { name: 'Approve driver' });
  assert.equal(await approve.isDisabled(), true);
  for (const box of await card.getByRole('checkbox').all()) await box.check();
  const note = card.getByLabel('Review evidence reference and decision note (no sensitive identifiers)');
  await note.fill(review.note);

  const reviewRoute = `**/api${reviewPath}`;
  await admin.route(reviewRoute, route => route.fulfill({ status: 403, json: { error: 'Active administrator access is required' } }));
  await approve.click();
  await card.getByRole('alert').filter({ hasText: 'Active administrator access is required' }).waitFor();
  assert.equal(await note.inputValue(), review.note);
  for (const box of await card.getByRole('checkbox').all()) assert.equal(await box.isChecked(), true);
  await admin.unroute(reviewRoute);

  const decision = admin.waitForResponse(r => r.url().endsWith(reviewPath) && r.request().method() === 'POST');
  await approve.click();
  assert.equal((await decision).status(), 200);
  await admin.getByText('Application approved. Dispatch access granted.', { exact: true }).waitFor();
  await accessRow.getByText('Dispatch access is active.', { exact: true }).waitFor();

  await accessRow.getByRole('button', { name: 'Revoke dispatch access' }).click();
  await accessRow.getByText('Dispatch access revoked.', { exact: true }).waitFor();
  await denied('/driver/deliveries');
  const restore = accessRow.getByRole('button', { name: 'Restore dispatch access' });
  const accessRoute = `**/api${accessPath}`;
  await admin.route(accessRoute, route => route.fulfill({ status: 409, json: { error: 'The driver license has expired. Review an updated application.' } }));
  await restore.click();
  await accessRow.getByRole('alert').filter({ hasText: /The driver license has expired/ }).waitFor();
  await admin.unroute(accessRoute);
  await restore.click();
  await accessRow.getByText('Dispatch access restored.', { exact: true }).waitFor();

  const replay = await api('applicant', '/driver/application', 'PUT', submittedBody);
  assert.equal(replay.version, 1);
  assert.equal(replay.status, 'approved');
  assert.equal((await request('/driver/application', 'PUT', { ...submittedBody, vehicleModel: 'Other' })).status, 409);
  await page.clock.runFor(16000);
  await page.getByText('Application status: approved', { exact: true }).waitFor();
  await page.getByRole('heading', { name: 'My deliveries' }).waitFor();
  assert.deepEqual(await api('applicant', '/driver/deliveries'), []);
  assert.equal((await request('/driver/offers')).status, 409);
  await page.clock.setSystemTime(Date.now());
  for (const [code, message] of [
    [1, /Location permission was denied/],
    [2, /GPS location is unavailable/],
    [3, /GPS timed out/],
  ]) {
    await page.evaluate(value => { window.qaLocationFailure = value; }, code);
    await page.getByRole('button', { name: 'Go online', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: message }).waitFor();
    assert.equal((await api('applicant', '/driver/availability')).available, false);
  }
  const goOnline = page.getByRole('button', { name: 'Go online', exact: true });
  const watchCount = () => page.evaluate(() => window.qaForegroundWatchStarts || 0);
  const waitForWatch = count => page.waitForFunction(before => window.qaForegroundWatchStarts > before, count);
  const emitFix = (age = 0) => page.evaluate(age => {
    const timestamp = Date.now() - age;
    window.qaEmitForegroundFix({ timestamp, coords: { latitude: 35.86, longitude: -84.67, accuracy: 9 } });
    return new Date(timestamp).toISOString();
  }, age);
  await page.evaluate(() => { window.qaLocationFailure = null; window.qaLocationAge = 180000; });
  const beforeStaleWatch = await watchCount();
  const beforeWatchCleanup = await page.evaluate(() => window.qaClearedForegroundWatch || 0);
  await goOnline.click();
  await waitForWatch(beforeStaleWatch);
  await emitFix(180000);
  assert.equal((await api('applicant', '/driver/availability')).available, false);
  await page.clock.fastForward(21000);
  await page.getByRole('alert').filter({ hasText: /stale or invalid GPS position/ }).waitFor();
  await page.waitForFunction(before => (window.qaClearedForegroundWatch || 0) > before, beforeWatchCleanup);
  await emitFix(); // Even a valid late update cannot complete a timed-out attempt.
  assert.equal((await api('applicant', '/driver/availability')).available, false);
  assert.equal(await goOnline.isEnabled(), true);
  await page.clock.setSystemTime(Date.now());
  await page.evaluate(() => { window.qaLocationAge = 0; });
  // Simulate the Permissions API changing while the watch is running. Keep
  // the device fixes and offline request on the same real loopback route.
  await page.evaluate(() => {
    const permission = Object.assign(new EventTarget(), { state: 'granted' });
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = descriptor => descriptor.name === 'geolocation'
      ? Promise.resolve(permission) : query(descriptor);
    window.qaSetGpsPermission = state => {
      permission.state = state;
      permission.dispatchEvent(new Event('change'));
    };
  });
  await page.getByRole('button', { name: 'Go online', exact: true }).click();
  await page.getByText('No paid deliveries available right now.', { exact: true }).waitFor();
  const setHidden = hidden => page.evaluate(hidden => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  const watchStarts = await page.evaluate(() => window.qaForegroundWatchStarts || 0);
  await setHidden(true);
  await page.getByText(/Foreground GPS sharing is paused/).waitFor();
  await expireDriverConnection(saved.profileId);
  assert.equal((await api('applicant', '/driver/availability')).readyForOffers, false);
  assert.equal((await request('/driver/offers')).status, 409);
  const gpsPath = '**/api/driver/location';
  await page.route(gpsPath, route => route.abort());
  await setHidden(false);
  await page.waitForFunction(count => window.qaForegroundWatchStarts > count, watchStarts);
  await emitFix();
  await page.getByText(/The location upload could not be confirmed/).waitFor();
  assert.equal((await api('applicant', '/driver/availability')).readyForOffers, false);
  await page.unroute(gpsPath);
  await page.clock.fastForward(16000);
  await emitFix();
  await page.getByText('Online — ready for offers', { exact: true }).waitFor();
  assert.equal((await api('applicant', '/driver/availability')).readyForOffers, true);
  await page.clock.setSystemTime(Date.now());

  const declinedPath = '**/api/driver/offers?declined=true';
  await page.route(declinedPath, route => route.fulfill({ json: [{
    orderId: 'declined-fixture', restaurantName: 'Stale offer fixture', declineId: 'fixture',
    declinedUntil: '2035-12-31T00:00:00.000Z',
  }] }));
  await page.getByRole('button', { name: 'Declined offers', exact: true }).click();
  await page.getByText(/Stale offer fixture/).waitFor();
  await page.unroute(declinedPath);
  await page.route(declinedPath, route => route.fulfill({ status: 403, json: { error: 'Simulated denied refresh' } }));
  await page.clock.fastForward(16000);
  await page.getByText(/ACCOUNT_403/).waitFor();
  assert.equal(await page.getByText(/Stale offer fixture/).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Reconsider offer' }).count(), 0);
  await page.unroute(declinedPath);

  const availabilityPath = '**/api/driver/availability';
  await page.route(availabilityPath, route => route.request().method() === 'GET'
    ? route.fulfill({ status: 403, json: { error: 'Simulated unavailable access' } }) : route.fallback());
  await page.clock.fastForward(16000);
  await page.getByText('Availability could not be verified.', { exact: true }).waitFor();
  assert.equal(await page.getByText('Online — ready for offers', { exact: true }).count(), 0);
  assert.equal(await page.getByRole('heading', { name: 'My deliveries' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Go offline', exact: true }).isEnabled(), true);
  await page.unroute(availabilityPath);
  await page.getByRole('button', { name: 'Retry availability', exact: true }).click();
  await page.getByText('Online — ready for offers', { exact: true }).waitFor();

  const access = await api('applicant', '/session/access');
  assert.equal(access.role, 'driver');
  assert.equal(access.driver, true);
  for (const flag of ['ownerMatched', 'ownerDriverMatched', 'administrator', 'superAdministrator']) assert.equal(access[flag], false);
  await denied('/admin/dispatch');
  await denied('/admin/driver-applications');
  await denied('/admin/profiles');
  await page.getByRole('button', { name: 'Go offline', exact: true }).click();
  await page.getByRole('button', { name: 'Go online', exact: true }).waitFor();
  assert.equal((await request('/driver/location', 'POST', {
    latitude: 35.87, longitude: -84.68, accuracyMeters: 20, observedAt: new Date().toISOString(),
  })).status, 409);
  await setHidden(true);
  await setHidden(false);
  await emitFix(); // A late callback from the old watch must stay fenced.
  assert.equal((await api('applicant', '/driver/availability')).available, false);

  await page.clock.setSystemTime(Date.now());
  // Chrome's offline hint can lag behind the link. Stall the write after
  // emitting that hint to exercise both the pending state and its deadline.
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  let stalledRoute;
  await page.route(availabilityPath, route => {
    if (route.request().method() === 'PUT') { stalledRoute = route; return; }
    return route.fallback();
  });
  const startWrite = page.waitForRequest(req =>
    req.url().endsWith('/api/driver/availability') && req.method() === 'PUT');
  await goOnline.click();
  await startWrite;
  await page.clock.fastForward(13000);
  await page.getByRole('alert').filter({ hasText: /Going online could not be confirmed/ }).waitFor();
  if (stalledRoute) await stalledRoute.abort().catch(() => {});
  await page.unroute(availabilityPath);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  assert.equal((await api('applicant', '/driver/availability')).available, false);
  assert.equal(await goOnline.isEnabled(), true);

  await page.clock.setSystemTime(Date.now());
  await page.evaluate(() => { window.qaLocationAge = 180000; });
  const beforeRetryWatch = await watchCount();
  await goOnline.click();
  await waitForWatch(beforeRetryWatch);
  await emitFix(180000);
  assert.equal((await api('applicant', '/driver/availability')).readyForOffers, false);
  const retryWrite = page.waitForRequest(req =>
    req.url().endsWith('/api/driver/availability') && req.method() === 'PUT');
  const observedAt = await emitFix();
  assert.equal((await retryWrite).postDataJSON().position.observedAt, observedAt);
  await page.getByText('Online — ready for offers', { exact: true }).waitFor();
  console.log('PASS: stale fix recovery, abandoned watches, and a stalled availability write allow retry without reloading or rewriting GPS timestamps.');
  const permissionStop = page.waitForResponse(response =>
    response.url().endsWith('/api/driver/availability') && response.request().method() === 'PUT' &&
    response.request().postDataJSON().available === false);
  await page.evaluate(() => window.qaSetGpsPermission('denied'));
  assert.equal((await permissionStop).status(), 200);
  await page.getByRole('alert').filter({ hasText: /Location permission was denied/ }).waitFor();
  await page.getByRole('button', { name: 'Go online', exact: true }).waitFor();
  await page.evaluate(() => window.qaSetGpsPermission('granted'));
  await setHidden(true);
  await setHidden(false);
  await emitFix();
  assert.equal((await api('applicant', '/driver/availability')).readyForOffers, false);
  console.log('PASS: explicit offline and runtime permission revocation end the foreground session; a late fix and restored permission cannot restart it.');
  await page.goto(origin + '/operations');
  await page.getByText('Administrator access required', { exact: false }).first().waitFor();
  await admin.close();
  await page.close();
  console.log('PASS: invited independent Android-width driver setup, draft survival, submission replay, screened administrator approval, inline denial/revoke/restore feedback and role restrictions. Local API/database and simulated Clerk.');
}
