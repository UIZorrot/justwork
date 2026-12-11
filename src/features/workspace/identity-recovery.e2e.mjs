import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { readFile, mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

// Run with: node src/features/workspace/identity-recovery.e2e.mjs
// Isolated browser profiles and a stub API: no production workspace is touched.
const root = path.resolve('dist-web');
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const file = path.resolve(root, `.${decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)}`);
  if (!file.startsWith(root + path.sep)) return res.writeHead(403).end();
  try {
    const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
    res.writeHead(200, { 'content-type': type }).end(await readFile(file));
  } catch { res.writeHead(404).end(); }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true });
try {
  await mkdir('output/playwright', { recursive: true });
  const context = await browser.newContext({ acceptDownloads: true });
  await context.route('**/v1/**', (route) => route.fulfill({ json: { ok: true, enabled: false } }));
  const page = await context.newPage();
  const url = `http://127.0.0.1:${server.address().port}`;
  await page.goto(url);
  await page.waitForFunction(() => localStorage.getItem('justwork.identity.v1'));
  // 备用选项默认折叠。每次打开工作台都从这个入口进入备份或恢复。
  const openSignInOptions = () => page.locator('#gate-sign-in-options > summary').click();
  assert.equal(await page.locator('[data-identity-backup]:visible').count(), 0);
  await openSignInOptions();
  await page.locator('[data-identity-backup]:visible').first().waitFor();
  const readId = () => page.evaluate(() => JSON.parse(localStorage.getItem('justwork.identity.v1')).userId);
  const original = await readId();
  await page.locator('[data-identity-backup]:visible').first().click();
  let dialog = page.locator('.identity-recovery-dialog');
  await dialog.locator('input').nth(0).fill('test backup password 2026');
  await dialog.locator('input').nth(1).fill('test backup password 2026');
  const downloadPromise = page.waitForEvent('download');
  await dialog.locator('[type=submit]').click();
  const download = await downloadPromise;
  const backup = path.resolve('output/playwright/identity-test-backup.json');
  await download.saveAs(backup);
  await dialog.waitFor({ state: 'detached' });
  // Simulate uninstall/reinstall by clearing only this isolated test browser.
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForFunction(() => localStorage.getItem('justwork.identity.v1'));
  await openSignInOptions();
  await page.locator('[data-identity-restore]:visible').waitFor();
  const fresh = await readId();
  assert.notEqual(original, fresh);
  const chooserPromise = page.waitForEvent('filechooser');
  await page.locator('[data-identity-restore]').click();
  await (await chooserPromise).setFiles(backup);
  dialog = page.locator('.identity-recovery-dialog');
  await dialog.locator('input').first().fill('wrong backup password');
  await dialog.locator('[type=submit]').click();
  await dialog.locator('[role=status]').filter({ hasText: /Could not|无法/ }).waitFor();
  assert.equal(await readId(), fresh);
  await dialog.locator('input').first().fill('test backup password 2026');
  page.once('dialog', (event) => event.accept());
  await Promise.all([page.waitForEvent('load'), dialog.locator('[type=submit]').click()]);
  await page.waitForFunction((expected) => JSON.parse(localStorage.getItem('justwork.identity.v1')).userId === expected, original);
  await page.waitForFunction(() => document.querySelector('input[type=file]'));
  await page.locator('.identity-recovery-dialog').waitFor({ state: 'detached' });
  assert.equal(await readId(), original);
  await openSignInOptions();
  await page.locator('[data-identity-backup]:visible').first().click();
  await page.locator('.identity-recovery-dialog').waitFor({ state: 'visible' });
  await page.screenshot({ path: 'output/playwright/identity-recovery.png', fullPage: true });
  console.log('PASS: encrypted export, reinstall with new ID, rejected wrong password, restore original member ID');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
