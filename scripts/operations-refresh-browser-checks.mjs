import assert from 'node:assert/strict';

async function verifyFinancialRecoveryQueue(page, origin) {
  const path = `${origin}/api/admin/financial-operations?openOnly=true`;
  const baseRow = { kind: 'expire_checkout', state: 'queued', attempts: 0, errorCode: null };
  const readMethods = [];
  let denied = false;
  await page.route(path, route => {
    readMethods.push(route.request().method());
    return denied
      ? route.fulfill({ status: 403, json: { error: 'Administrator access required' } })
      : route.fulfill({ json: [
        { ...baseRow, id: 'fixture-held-expiry', blockedByReconciliation: true },
        { ...baseRow, id: 'fixture-queued-expiry', blockedByReconciliation: false },
      ] });
  });
  try {
    await page.reload();
    const blocked = page.getByText('fixture-held-expiry', { exact: true }).locator('..');
    const queued = page.getByText('fixture-queued-expiry', { exact: true }).locator('..');
    await blocked.getByText(/Blocked by another operation in reconciliation/).waitFor();
    await queued.getByText(/Waiting for the first worker attempt/).waitFor();
    assert.equal(await blocked.getByRole('button').count(), 0);
    denied = true;
    const deniedRead = page.waitForResponse(response => response.url() === path && response.status() === 403);
    await page.clock.fastForward(5001);
    await deniedRead;
    await blocked.waitFor({ state: 'detached' });
    await queued.waitFor({ state: 'detached' });
    assert.ok(readMethods.length >= 2 && readMethods.every(method => method === 'GET'));
  } finally {
    await page.unroute(path);
  }
}

async function verifyServiceHealthPolling(page, origin, health, name) {
  const healthPath = `${origin}/api/admin/operational-health`;
  const inboxPath = `${origin}/api/admin/webhook-inbox?state=reconciliation`;
  let reads = 0;
  let heldRead;
  const workers = [
    { workerId: 'finance-current', component: 'finance', progress: 'recent' },
    { workerId: 'finance-old', component: 'finance', progress: 'stale' },
    { workerId: 'order-timing-stale', component: 'order-timing', progress: 'stale' },
    { workerId: 'push-ahead', component: 'push', progress: 'future' },
  ].map(worker => ({ ...worker, lastSuccessAt: health.observedAt }));
  await page.route(healthPath, async route => {
    const observedAt = new Date(Date.parse(health.observedAt) + ++reads * 60000).toISOString();
    await heldRead;
    await route.fulfill({ json: { ...health, observedAt, workers } });
  });
  await page.route(inboxPath, route => route.fulfill({ json: [{
    id: 'fixture-poll-event', eventType: 'checkout.session.completed',
    state: 'reconciliation', attempts: 1, errorCode: null,
  }] }));
  await page.reload();
  const serviceStatus = page.getByText(/Last updated:/).first();
  await serviceStatus.waitFor();
  const progress = page.getByText('Worker progress', { exact: true });
  const serviceDetails = page.getByText('Technical work queues and background processing', { exact: true });
  await serviceDetails.click();
  await progress.click();
  await page.getByText(/^finance: recent progress/).waitFor();
  await page.getByText(/^order-timing: stale; investigate/).waitFor();
  await page.getByText(/^push: heartbeat timestamp ahead of server time/).waitFor();
  assert.equal(await page.getByText(/^finance: stale; investigate/).count(), 0);
  const history = page.getByText('Historical worker instances (1)', { exact: true });
  await history.click();
  await page.getByText(/^finance: last reported/).waitFor();
  await history.click();
  await progress.click();
  await serviceDetails.click();
  const recovery = page.locator('details').filter({ has: page.locator('summary', { hasText: /^Payment event recovery \(webhooks\)$/ }) });
  await recovery.locator(':scope > summary').click();
  const event = recovery.locator('details').filter({ hasText: 'fixture-poll-event' });
  await event.locator('summary').click();
  const draft = event.getByLabel('Recovery reason');
  await draft.fill('Preserve this unsigned recovery draft.');
  await draft.evaluate(input => input.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const refresh = page.getByRole('button', { name: 'Refresh service status', exact: true });
  const retry = event.getByRole('button', { name: 'Queue audited retry', exact: true });
  await page.evaluate(() => {
    window.qaPolledButtons = [...document.querySelectorAll('button')].filter(button =>
      ['Refresh service status', 'Queue audited retry', 'Apply filter', 'Refresh telephone queue', 'Refresh restaurant confirmation'].includes(button.textContent.trim()));
    window.qaPolledDisables = 0;
    window.qaPollObserver = new MutationObserver(records => {
      window.qaPolledDisables += records.filter(record => window.qaPolledButtons.includes(record.target)).length;
    });
    window.qaPollObserver.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['disabled'] });
  });

  async function checkRead(start, during) {
    let release;
    heldRead = new Promise(resolve => { release = resolve; });
    const requested = page.waitForRequest(healthPath);
    const responded = page.waitForResponse(healthPath);
    try {
      await start();
      await requested;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      await during();
    } finally {
      release();
      heldRead = undefined;
    }
    assert.ok((await responded).ok());
    await page.waitForFunction(previous => document.querySelector('#system .roco-observed')?.textContent !== previous, statusBefore);
  }

  let statusBefore;
  const scrollBefore = await page.evaluate(() => scrollY);
  for (let cycle = 0; cycle < 3; cycle++) {
    statusBefore = await serviceStatus.textContent();
    await checkRead(() => page.clock.fastForward(15001), async () => {
      assert.equal(await refresh.isEnabled(), true, `${name}: automatic health polling leaves the refresh enabled`);
      assert.equal(await refresh.evaluate(button => getComputedStyle(button).opacity), '1');
      assert.equal(await retry.isEnabled(), true);
    });
    assert.equal(await recovery.getAttribute('open'), '');
    assert.equal(await event.getAttribute('open'), '');
    assert.equal(await draft.inputValue(), 'Preserve this unsigned recovery draft.');
    assert.equal(await draft.evaluate(input => document.activeElement === input), true);
    const scrollAfter = await page.evaluate(() => scrollY);
    assert.ok(Math.abs(scrollAfter - scrollBefore) <= 3, `${name}: service refresh moved scroll from ${scrollBefore} to ${scrollAfter}`);
  }
  assert.deepEqual(await page.evaluate(() => {
    window.qaPollObserver.disconnect();
    return [window.qaPolledDisables, window.qaPolledButtons.every(button => button.isConnected)];
  }), [0, true], `${name}: polled controls are neither disabled nor replaced`);

  statusBefore = await serviceStatus.textContent();
  await checkRead(() => page.clock.fastForward(15001), async () => {
    const inFlight = reads;
    await refresh.click();
    await refresh.and(page.locator(':disabled')).waitFor();
    assert.equal(reads, inFlight, 'Manual refresh joins the active health request');
  });
  await refresh.click({ trial: true });
  statusBefore = await serviceStatus.textContent();
  const beforeManual = reads;
  await checkRead(() => refresh.click(), async () => {
    await refresh.and(page.locator(':disabled')).waitFor();
  });
  assert.equal(reads, beforeManual + 1);
  await page.unroute(healthPath);
  await page.unroute(inboxPath);
}

async function verifyLedgerSelection(page, origin) {
  const older = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const newer = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
  const mismatched = 'cccccccc-cccc-4ccc-accc-cccccccccccc';
  const ledger = page.getByRole('heading', { name: 'Operational ledger' }).locator('..');
  const input = ledger.getByLabel('Filter by order ID');
  const apply = ledger.getByRole('button', { name: 'Apply filter', exact: true });
  const selected = id => ledger.getByText(`Showing journals for order ${id}.`, { exact: true });
  const ledgerPath = url => url.origin === origin && url.pathname === '/api/admin/ledger';
  let heldRead, startedOlder, finishedOlder;
  await page.route(ledgerPath, async route => {
    const id = new URL(route.request().url()).searchParams.get('orderId');
    const delayed = id === older && !!heldRead;
    if (delayed) { startedOlder(); await heldRead; }
    const response = { json: {
      balanced: true, currency: 'USD', notice: '', missingPaymentBaselines: '0',
      scope: { orderId: id === mismatched ? older : id },
      nextCursor: null, balances: [], journals: [],
    } };
    if (delayed) {
      try {
        await route.fulfill(response);
      } catch (error) {
        // Switching scope can abort the old transport before the fixture replies.
        if (!route.request().failure()) throw error;
      } finally {
        finishedOlder();
      }
    } else await route.fulfill(response);
  });
  await input.fill(older);
  await apply.click();
  await selected(older).waitFor();
  await input.fill(` ${newer.toUpperCase()} `);
  for (let cycle = 0; cycle < 2; cycle++) {
    const servicePoll = page.waitForResponse(`${origin}/api/admin/operational-health`);
    await page.clock.fastForward(15001);
    assert.ok((await servicePoll).ok());
    assert.equal(await input.inputValue(), ` ${newer.toUpperCase()} `);
    await selected(older).waitFor();
  }
  await page.evaluate(() => {
    window.qaAuthReady = false;
    window.dispatchEvent(new Event('qa-auth-change'));
  });
  await ledger.waitFor({ state: 'hidden' });
  const resumedRead = page.waitForResponse(response => {
    const url = new URL(response.url());
    return ledgerPath(url) && url.searchParams.get('orderId') === older;
  });
  await page.evaluate(() => {
    window.qaAuthReady = true;
    window.dispatchEvent(new Event('qa-auth-change'));
  });
  assert.ok((await resumedRead).ok());
  await input.waitFor();
  assert.equal(await input.inputValue(), ` ${newer.toUpperCase()} `);
  await selected(older).waitFor();

  let releaseOlder;
  heldRead = new Promise(resolve => { releaseOlder = resolve; });
  const olderStarted = new Promise(resolve => { startedOlder = resolve; });
  const olderFinished = new Promise(resolve => { finishedOlder = resolve; });
  try {
    await ledger.getByRole('button', { name: 'Refresh', exact: true }).click();
    await olderStarted;
    await apply.click();
    await selected(newer).waitFor();
    assert.equal(await input.inputValue(), newer);
  } finally {
    releaseOlder();
    heldRead = undefined;
  }
  await olderFinished;
  await selected(newer).waitFor();
  assert.equal(await selected(older).count(), 0);

  await input.fill(mismatched);
  await apply.click();
  await ledger.getByRole('alert').filter({ hasText: 'did not confirm the requested order filter' }).waitFor();
  assert.equal(await ledger.getByRole('table').count(), 0);
  assert.equal(await input.inputValue(), mismatched);
  await ledger.getByRole('button', { name: 'Clear filter', exact: true }).click();
  await ledger.getByText('Showing journals for all orders.', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '');
  await page.unroute(ledgerPath);
}

async function verifyTelephoneQueue(page, origin, orderId) {
  const path = `${origin}/api/admin/telephone-orders`;
  const contactPath = `${origin}/api/orders/${orderId}/guest-contact`;
  const refresh = page.getByRole('button', { name: 'Refresh telephone queue', exact: true });
  const notes = page.getByLabel('Call notes / unavailable items / price discrepancies');
  const save = page.getByRole('button', { name: 'Save telephone response' });
  let status = 200;
  let denyContact = false;
  let reads = 0;
  let heldRead;
  const entry = {
    order: { id: orderId, placedAt: new Date().toISOString(), reservationExpiresAt: new Date(Date.now() + 600000).toISOString(), subtotalCents: 500, totalCents: 600 },
    restaurant: { name: 'Telephone polling fixture', phone: '5550100' },
    confirmation: { status: 'pending', version: 1 },
    items: [],
    hours: [],
  };
  await page.route(path, async route => {
    reads++;
    await heldRead;
    await route.fulfill({ status, json: status === 200 ? [entry] : { error: 'Injected telephone queue refresh failure' } });
  });
  await page.route(`${origin}/api/admin/telephone-restaurants`, route => route.fulfill({ json: [{
    id: 'telephone-restaurant-fixture', name: 'Receipt mode fixture', phone: '5550100', receiptMode: 'telephone',
  }] }));
  await page.route(contactPath, route => denyContact
    ? route.fulfill({ status: 403, json: { error: 'Contact access denied by fixture' } })
    : route.fulfill({ json: { name: 'Guest contact fixture', phone: '5550101', email: 'guest@example.invalid' } }));
  await page.reload();
  await notes.fill('Keep this call draft through polling.');
  await page.getByText('Configure restaurant receipt modes', { exact: true }).click();
  const receiptMode = page.getByText('Receipt mode fixture', { exact: true });
  await receiptMode.waitFor();
  const contact = page.getByRole('button', { name: 'Guest delivery contact', exact: true });
  const callGuest = page.getByRole('link', { name: 'Call guest', exact: true });
  const contactEmail = page.getByText(/guest@example\.invalid/);
  await contact.click();
  await callGuest.waitFor();
  await contactEmail.waitFor();
  await contact.click();
  denyContact = true;
  await contact.click();
  await page.getByRole('alert').filter({ hasText: 'Contact access denied by fixture' }).waitFor();
  assert.equal(await callGuest.count(), 0, 'A denied contact refresh removes the cached phone number');
  assert.equal(await contactEmail.count(), 0);
  await contact.click();
  denyContact = false;
  await contact.click();
  await callGuest.waitFor();

  async function holdRead(start, verify) {
    let release;
    heldRead = new Promise(resolve => { release = resolve; });
    const requested = page.waitForRequest(path);
    const responded = page.waitForResponse(path);
    try {
      await start();
      await requested;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      await verify();
    } finally {
      release();
      heldRead = undefined;
    }
    assert.ok((await responded).ok());
    await refresh.waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('button')]
      .some(button => button.textContent.trim() === 'Refresh telephone queue' && !button.disabled));
  }
  await holdRead(() => page.clock.fastForward(10001), async () => {
    assert.equal(await refresh.isEnabled(), true, 'The automatic fetch must leave the button enabled');
    assert.equal(await refresh.evaluate(button => getComputedStyle(button).opacity), '1');
    const alreadyStarted = reads;
    await refresh.click();
    assert.equal(await refresh.isDisabled(), true, 'A manual refresh still shows its busy state');
    assert.equal(reads, alreadyStarted, 'A manual click can join an automatic refresh without replaying it');
  });
  const beforeManual = reads;
  await holdRead(() => refresh.click(), async () => {
    assert.equal(await refresh.isDisabled(), true, 'A standalone manual refresh is busy until its response');
  });
  assert.equal(reads, beforeManual + 1);

  for (const nextStatus of [503, 200, 403]) {
    status = nextStatus;
    const responded = page.waitForResponse(response => response.url() === path && response.status() === status);
    await page.clock.fastForward(nextStatus === 503 ? 10001 : 13001);
    await responded;
    if (status === 403) {
      await notes.waitFor({ state: 'detached' });
      await receiptMode.waitFor({ state: 'detached' });
    } else {
      const stale = page.getByText(/The telephone queue could not refresh\. Drafts are retained/);
      if (status === 503) {
        // Let each normal retry settle before advancing to the next backoff.
        for (const delay of [1000, 2000, 4000]) {
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
          const retry = page.waitForResponse(response => response.url() === path && response.status() === 503);
          await page.clock.fastForward(delay + 100);
          await retry;
        }
        await stale.waitFor();
      } else {
        await stale.waitFor({ state: 'detached' });
      }
      assert.equal(await notes.inputValue(), 'Keep this call draft through polling.');
      assert.equal(await save.isDisabled(), status === 503);
    }
  }
}

export async function verifyOperationsRefresh({ actor, api, origin, orderId = 'ffffffff-ffff-4fff-afff-ffffffffffff' }) {
  const config = await api('admin', '/commerce/config');
  for (const [name, options] of [
    ['phone', {}],
    ['desktop', { viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false }],
  ]) {
    const page = await actor('admin', options);
    try {
      await page.addInitScript(() => {
        const scrollIntoView = Element.prototype.scrollIntoView;
        window.qaOwnerAnchorScrolls = 0;
        Element.prototype.scrollIntoView = function (...args) {
          if (this.id === 'system') window.qaOwnerAnchorScrolls++;
          return scrollIntoView.apply(this, args);
        };
      });
      await page.clock.install();
      let supportReads = 0;
      let configReads = 0;
      let supportStatus = 200;
      const supportPath = `${origin}/api/admin/support/cases`;
      await page.route(supportPath, route => supportStatus !== 200
        ? route.fulfill({ status: supportStatus, json: { error: 'Injected queue refresh error' } })
        : route.fulfill({ json: [{
        id: 'browser-support-refresh', subject: `Support update ${++supportReads}`, message: 'Disposable support fixture',
        status: 'open', version: supportReads, orderId: null, resolution: null,
      }] }));
      await page.route(`${origin}/api/commerce/config`, route => route.fulfill({ json: {
        ...config, pricing: { ...config.pricing, deliveryFeeCents: config.pricing.deliveryFeeCents + 100 * configReads++ },
      } }));
      await page.goto(`${origin}/operations#system`);
      await page.waitForFunction(() => window.qaOwnerAnchorScrolls === 1);
      const open = page.locator('details').filter({ has: page.locator('summary', { hasText: /^Pricing settings$/ }) });
      const closed = page.locator('details').filter({ has: page.locator('summary', { hasText: /^Payment setup, delivery-area checks and guest test access$/ }) });
      await page.getByRole('heading', { name: /Support update 1/ }).waitFor();
      await closed.locator(':scope > summary').click();
      await closed.locator(':scope > summary').click();
      const lookup = page.getByLabel('Payment verification order ID');
      await lookup.fill(orderId);
      await page.getByRole('button', { name: 'Inspect saved payment', exact: true }).click();
      const inspection = page.getByRole('region', { name: 'Saved payment evidence' });
      await inspection.waitFor();
      await inspection.getByText('No Stripe TEST payment is saved for this order.', { exact: true })
        .or(inspection.getByRole('alert')).waitFor();
      const ledger = page.getByRole('heading', { name: 'Operational ledger' }).locator('..');
      const appliedScope = ledger.getByText(`Showing journals for order ${orderId}.`, { exact: true });
      const filter = ledger.getByLabel('Filter by order ID');
      await filter.fill(orderId);
      await ledger.getByRole('button', { name: 'Apply filter' }).click();
      await appliedScope.waitFor();
      await filter.fill('aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa');
      await open.locator(':scope > summary').click();
      const fee = open.getByLabel('Delivery fee ($)', { exact: true });
      await fee.fill('8.91');
      await fee.evaluate(input => {
        input.scrollIntoView({ block: 'center', behavior: 'instant' });
        window.qaAdminDraftInput = input;
      });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const initialTop = (await fee.boundingBox()).y;
      const scrollBefore = await page.evaluate(() => scrollY);
      assert.ok(scrollBefore > 0);

      const poll = page.waitForResponse(supportPath);
      await page.clock.fastForward(31000);
      assert.ok((await poll).ok());
      await page.getByRole('heading', { name: /Support update [2-9]/ }).first().waitFor();
      const configurationRefresh = page.waitForResponse(`${origin}/api/commerce/config`);
      await page.evaluate(() => {
        window.qaAuthRevision = 1;
        window.dispatchEvent(new Event('qa-auth-change'));
        // Refocus refreshes stale configuration alongside the interval reads.
        window.dispatchEvent(new Event('visibilitychange'));
      });
      assert.ok((await configurationRefresh).ok());
      await open.getByText(/Saved pricing changed while you were editing/).waitFor();
      assert.equal(await open.getAttribute('open'), '', `${name}: expanded section survives refresh`);
      assert.equal(await closed.getAttribute('open'), null, `${name}: intentionally closed section stays closed`);
      assert.equal(await fee.inputValue(), '8.91', `${name}: unsaved price survives refresh`);
      assert.equal(await fee.evaluate(input => input === window.qaAdminDraftInput && document.activeElement === input), true);
      assert.equal(await filter.inputValue(), 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa');
      assert.ok(await appliedScope.isVisible());
      assert.ok(await inspection.isVisible());
      assert.equal(await page.evaluate(() => window.qaOwnerAnchorScrolls), 1, `${name}: polling never realigns the initial hash`);
      const currentTop = (await fee.boundingBox()).y;
      assert.ok(Math.abs(currentTop - initialTop) <= 3, `${name}: edited field moved from ${initialTop} to ${currentTop}`);
      assert.equal(await open.getByRole('button', { name: 'Save pricing policy for provider testing' }).isDisabled(), true);
      await open.getByRole('button', { name: 'Discard draft and load saved pricing' }).click();
      assert.equal(await fee.inputValue(), String((config.pricing.deliveryFeeCents + 100 * (configReads - 1)) / 100));

      const supportNote = page.getByRole('textbox', { name: 'Response to requester' });
      const saveCase = page.getByRole('button', { name: 'Update case & notify requester' });
      await supportNote.fill('Keep this unsent response through queue updates.');
      for (const status of [503, 200, 403]) {
        supportStatus = status;
        const refreshed = page.waitForResponse(response => response.url() === supportPath && response.status() === status);
        await page.clock.fastForward(31000);
        await refreshed;
        if (status === 503) await page.getByText(/Support queue could not refresh. Drafts are retained/).waitFor();
        if (status === 200) await page.getByText(/Support queue could not refresh/).waitFor({ state: 'detached' });
        if (status === 403) {
          await supportNote.waitFor({ state: 'detached' });
        } else {
          assert.equal(await supportNote.inputValue(), 'Keep this unsent response through queue updates.');
          assert.equal(await saveCase.isDisabled(), status === 503);
        }
      }

      // A slow initial read must not realign the page after an owner starts work.
      const health = await api('admin', '/admin/operational-health');
      let releaseHealth;
      const holdHealth = new Promise(resolve => { releaseHealth = resolve; });
      await page.route(`${origin}/api/admin/operational-health`, async route => {
        await holdHealth;
        await route.fulfill({ json: health });
      });
      try {
        await page.reload();
        await open.locator(':scope > summary').click();
      } finally {
        releaseHealth();
      }
      await page.getByText(/Last updated:/).first().waitFor();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.evaluate(() => window.qaOwnerAnchorScrolls), 0, `${name}: interaction cancels delayed shortcut alignment`);
      assert.equal(await open.getAttribute('open'), '');
      await page.unroute(`${origin}/api/admin/operational-health`);
      await verifyServiceHealthPolling(page, origin, health, name);
      await verifyLedgerSelection(page, origin);
      await verifyTelephoneQueue(page, origin, orderId);
      await verifyFinancialRecoveryQueue(page, origin);
    } finally {
      await page.close();
    }
  }
  console.log('PASS: administrator polling and same-account session updates preserve viewport, section state, drafts, ledger scope and inspection in phone and desktop Chromium.');
  console.log('PASS: three 15-second service polls update status without disabling or replacing controls; manual refresh stays single-flight.');
  console.log('PASS: ledger drafts and applied scopes survive polls and auth restoration, and late or mismatched responses cannot replace the selected scope.');
  console.log('PASS: telephone queue polling keeps refresh visually stable, manual refresh stays single-flight, and denied reads hide protected records.');
  console.log('PASS: guest contact denial clears cached contact details until a successful authorized read.');
  console.log('PASS: financial recovery shows queued and blocked work distinctly, uses GET only, and hides rows when access is denied.');
}
