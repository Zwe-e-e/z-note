// Isolated Chrome test. Synthetic notebook, no network, native host or user profile.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const labels = ['Download backup', 'Restore from backup', 'Open from existing folder', 'Save to local folder', 'Save on Google Drive'];
const fixture = { app: 'znote', version: 1, exported: Date.now(), pages: [
  { id: 'book01', type: 'notebook', title: 'Example notebook', created: 10, updated: 10, mod: 10, content: {} },
  { id: 'note01', type: 'note', title: 'Example note', parentId: 'book01', created: 11, updated: 11, mod: 11,
    content: { blocks: [{ id: 'block01', t: 'p', html: 'Recovered test text' }] } }
], images: [], settings: { seeded: true, style: {}, tomb: {} } };

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, offline: true });
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(6000);
    page.on('pageerror', e => errors.push(e.message));
    const button = name => page.getByRole('button', { name, exact: true });
    const panel = page.locator('.notebook-panel');
    async function check() {
      await panel.waitFor();
      assert.deepEqual(await panel.getByRole('button').allTextContents(), labels);
      assert.equal(await panel.evaluate(p => p.scrollWidth > p.clientWidth + 1), false);
    }
    // Chrome's private filesystem is unavailable to file: URLs. Fulfil all requests
    // from the local test build without opening a port or allowing network access.
    const base = path.resolve(process.env.ZNOTE_TEST_BUILD || path.join(__dirname, '..'));
    await context.route('https://znote.test/**', route => {
      const file = decodeURIComponent(new URL(route.request().url()).pathname.slice(1));
      if (file !== 'Z Note.html' && !/^app\/[\w/.-]+$/.test(file)) return route.abort();
      const resolved = path.resolve(base, file);
      if (!resolved.startsWith(base + path.sep)) return route.abort();
      return route.fulfill({ path: resolved });
    });
    await page.goto('https://znote.test/Z%20Note.html');
    await check();
    await page.waitForFunction(() => ZN.store.ready && ZN.store.pages.size === 10);
    if (process.env.ZNOTE_TEST_OUTPUT) await page.locator('.modal').screenshot({ path: path.join(process.env.ZNOTE_TEST_OUTPUT, 'backup-panel.png') });
    const file = page.waitForEvent('filechooser');
    await button(labels[1]).click();
    await (await file).setFiles({ name: 'Example.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fixture)) });
    await button('Restore').click();
    await page.getByText(/Backup restored on this PC/).waitFor();
    await check();
    assert.deepEqual(await page.evaluate(() => [ZN.store.pages.size, ZN.store.get('note01').title, !!ZN.sync.dir]), [2, 'Example note', false]);
    // Use a private Chrome filesystem in this disposable profile in place of a real PC folder.
    await page.evaluate(() => {
      window.showDirectoryPicker = () => navigator.storage.getDirectory();
      ZN.sync.supported = true;
    });
    await button(labels[3]).click();
    await page.getByText(/Saved to your local folder/).waitFor().catch(async e => {
      throw new Error((await panel.locator('.notebook-status').textContent()) || e.message);
    });
    const saved = await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const sub = await root.getDirectoryHandle('Z Note notebook');
      const pages = await sub.getDirectoryHandle('pages');
      const handle = await pages.getFileHandle('note01.json');
      return JSON.parse(await (await handle.getFile()).text());
    });
    assert.equal(saved.title, 'Example note');
    assert.equal(saved.content.blocks[0].html, 'Recovered test text');
    await page.evaluate(() => { ZN.desktopDrive = { async save() { return ZN.store.get('note01')?.title === 'Example note'; } }; });
    await button(labels[4]).click();
    await page.getByText(/Saved on Google Drive.*iPhone/).waitFor();
    await panel.locator('xpath=ancestor::*[@role="dialog"]').getByRole('button', { name:'Close', exact: true }).click();
    await page.locator('.source-folder').click();
    await check();
    await page.keyboard.press('Escape');
    await button('Style & data').click();
    await page.getByRole('tab', { name:'Sync & backup' }).click();
    await check();
    assert.equal(await page.getByText('Start a fresh notebook…').count(), 0);
    await page.setViewportSize({ width: 414, height: 720 });
    await check();
    await page.reload();
    await page.waitForFunction(() => ZN.store.ready && ZN.sync.dir && ZN.sync.state === 'ready' && !ZN.sync.activity().busy);
    await page.evaluate(async () => {
      ZN.store.update('note01', { title: 'Edited after reopening' });
      await ZN.store.flush();
    });
    await page.waitForFunction(async () => {
      const root = await navigator.storage.getDirectory();
      const sub = await root.getDirectoryHandle('Z Note notebook');
      const pages = await sub.getDirectoryHandle('pages');
      const file = await pages.getFileHandle('note01.json');
      return JSON.parse(await (await file.getFile()).text()).title === 'Edited after reopening';
    }, undefined, { timeout: 12000, polling: 400 });
    assert.deepEqual(errors, []);
    console.log('PASS: five buttons in all three desktop views, offline restore, local file contents, auto-sync after reload, mocked Drive save, narrow layout');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
