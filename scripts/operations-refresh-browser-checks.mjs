import assert from 'node:assert/strict';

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
    } finally {
      await page.close();
    }
  }
  console.log('PASS: administrator polling and same-account session updates preserve viewport, section state, drafts, ledger scope and inspection in phone and desktop Chromium.');
}
