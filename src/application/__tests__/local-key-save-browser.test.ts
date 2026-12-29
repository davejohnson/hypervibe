/// <reference lib="es2024.promise" />
import { randomBytes } from 'node:crypto';
import type { ReviewArtifact } from '../../adapters/storage/local-review-catalog.js';
import { startLocalReviewServer } from '../local-review-server.js';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { serveMultiPastePage, servePastePage } from '../local-paste-page.js';

// Use the installed Chrome (also supplied on the normal Ubuntu CI runner).
// Chrome shares the runner with three busy test workers, so a page test can pass the 10s default.
describe('saving on the local setup pages', { timeout: 60_000 }, () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' }); }, 60_000); // Starting Chrome beside three busy test workers can take longer than the 10s default.
  afterAll(async () => { await browser?.close(); });

  it('shows each file before the bulk action, submits once, and keeps unfinished input through a partial failure', async () => {
    const opened = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<void>();
    const writes: string[] = [];
    const files = { FIRST: '/example/staging & test/.env', SECOND: '/example/.env.staging' };
    const result = serveMultiPastePage({
      key: 'browser-test-collection', provider: 'secret', scope: 'staging', waitMs: 15000, openBrowser: opened.resolve,
      spec: { tabTitle: 'Keys', eyebrow: 'Add keys', titleHtml: 'Add keys for staging', leadHtml: 'Example', rows: [],
        fields: [{ id: 'FIRST', fromFile: files.FIRST }, { id: 'SECOND', fromFile: files.SECOND }, { id: 'MANUAL' }],
        agent: 'Codex', storedWhere: 'Saved to the example store', doneTitle: 'Keys saved' },
      accept: async (id, input) => {
        writes.push(id);
        if (id === 'FIRST') { started.resolve(); await finishWrite.promise; }
        if (id === 'SECOND' && typeof input !== 'string') return { ok: false, error: 'File value was rejected.' };
        return { ok: true, message: 'saved' };
      },
    });
    const page = await browser.newPage();
    try {
      const url = await opened.promise;
      await page.goto(url);
      const bulk = page.locator('button[name=fromfile][value="*"]');
      for (const [id, file] of Object.entries(files)) {
        const preceding = await bulk.locator('xpath=preceding::li').allTextContents();
        expect(preceding.some(item => item.includes(id) && item.includes(file))).toBe(true);
      }
      await page.getByLabel('MANUAL', { exact: true }).fill('keep-this-draft');
      const posts: string[] = [];
      page.on('request', request => { if (request.method() === 'POST') posts.push(request.postData()!); });
      await bulk.click();
      await started.promise;
      expect(await bulk.isDisabled()).toBe(true);
      expect(await bulk.innerText()).toMatch(/saving/i);
      const spinner = "getComputedStyle(document.querySelector('button[aria-busy=true]'), '::before').animationName";
      expect(await page.evaluate(spinner)).toBe('local-form-spin');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      expect(await page.evaluate(spinner)).toBe('none');
      expect(await page.getByRole('status').allTextContents()).toEqual([expect.stringMatching(/saving/i)]);
      expect(await page.locator('button[type=submit]:enabled').count()).toBe(0);
      await page.evaluate("document.querySelector('form').requestSubmit()");
      await page.keyboard.press('Enter');
      expect(await page.getByLabel('FIRST', { exact: true }).isEditable()).toBe(false);
      expect(await page.getByLabel('MANUAL', { exact: true }).isEditable()).toBe(true);
      // An independently opened copy cannot begin another write during the first request.
      const duplicate = await page.request.post(url, { headers: { origin: new URL(url).origin, 'x-hv-fetch': '1' },
        form: { nonce: new URL(url).pathname.split('/').pop()!, fromfile: '*' } });
      expect(duplicate.status()).toBe(409);
      expect(writes).toEqual(['FIRST']);
      finishWrite.resolve();
      await page.getByText('File value was rejected.').waitFor();
      expect(posts).toHaveLength(1);
      expect(posts[0]).not.toContain('keep-this-draft');
      expect(await page.getByLabel('MANUAL', { exact: true }).inputValue()).toBe('keep-this-draft');
      expect(await page.locator('button[name=fromfile][value=SECOND]').isEnabled()).toBe(true);
      // Enter on this field must save the replacement the operator just entered.
      await page.getByLabel('SECOND', { exact: true }).fill('replacement');
      await page.getByLabel('SECOND', { exact: true }).press('Enter');
      await page.locator('[data-field=SECOND].saved').waitFor({ state: 'attached' });
      await page.getByLabel('MANUAL', { exact: true }).press('Enter');
      await page.getByRole('heading', { name: 'Keys saved' }).waitFor();
      expect(writes).toEqual(['FIRST', 'SECOND', 'SECOND', 'MANUAL']);
      expect((await result).status).toBe('connected');
    } finally { finishWrite.resolve(); await page.close(); }
  });

  it('shows the action in progress for a single file, generation, skipping, and saving pasted values together', async () => {
    const opened = Promise.withResolvers<string>();
    const writes: string[] = [];
    const result = serveMultiPastePage({
      key: 'browser-test-actions', provider: 'test', scope: 'staging', openBrowser: opened.resolve,
      spec: { tabTitle: 'Keys', eyebrow: 'Staging', titleHtml: 'Add keys', leadHtml: '', rows: [],
        fields: [{ id: 'FILE', fromFile: '/example/.env' }, { id: 'GENERATED', allowGenerate: true }, { id: 'OPTIONAL', optional: true },
          { id: 'MANUAL_ONE' }, { id: 'MANUAL_TWO' }], agent: 'Codex', storedWhere: 'Saved locally', doneTitle: 'Keys saved' },
      accept: async id => { writes.push(id); return { ok: true, message: 'saved' }; },
    });
    const page = await browser.newPage();
    try {
      await page.goto(await opened.promise);
      await page.getByLabel('MANUAL_ONE', { exact: true }).fill('draft-one');
      await page.getByLabel('MANUAL_TWO', { exact: true }).fill('draft-two');
      // A dropped response must expose recovery and leave every unfinished field usable.
      await page.route('**/connect/**', route => route.abort(), { times: 1 });
      await page.getByRole('button', { name: 'Save file value' }).click();
      await page.getByText(/could not confirm this save/i).waitFor();
      expect(await page.getByLabel('FILE', { exact: true }).isEditable()).toBe(true);
      expect(await page.getByLabel('MANUAL_ONE', { exact: true }).inputValue()).toBe('draft-one');
      for (const [action, progress] of [
        ['Save file value', 'Saving file value…'], ['Generate', 'Generating…'], ['Skip for now', 'Skipping…'], ['Save all', 'Saving values…'],
      ]) {
        const proceed = Promise.withResolvers<void>();
        const posted = Promise.withResolvers<void>();
        await page.route('**/connect/**', async route => { posted.resolve(); await proceed.promise; await route.continue(); }, { times: 1 });
        const reply = page.waitForResponse(response => response.request().method() === 'POST');
        try {
          await page.getByRole('button', { name: action!, exact: true }).click();
          await posted.promise;
          expect(await page.getByRole('button', { name: progress!, exact: true }).isDisabled()).toBe(true);
          expect(await page.getByRole('status').textContent()).toBe(progress);
        } finally { proceed.resolve(); }
        await reply;
        await page.locator('form[aria-busy=true]').waitFor({ state: 'detached' });
      }
      await page.getByRole('heading', { name: 'Keys saved' }).waitFor();
      expect(writes).toEqual(['FILE', 'GENERATED', 'MANUAL_ONE', 'MANUAL_TWO']);
      expect(await result).toMatchObject({ status: 'connected', skipped: ['OPTIONAL'] });
    } finally { await page.close(); }
  });

  it('keeps explicit saves working without scripts and never imports every file because Enter was pressed in a draft', async () => {
    const opened = Promise.withResolvers<string>();
    const writes: string[] = [];
    const result = serveMultiPastePage({ key: 'no-script-save', provider: 'test', scope: 'staging', openBrowser: opened.resolve,
      spec: { tabTitle: 'Keys', eyebrow: 'Staging', titleHtml: 'Add keys', leadHtml: '', rows: [], agent: 'Codex',
        storedWhere: 'Saved locally', doneTitle: 'Keys saved', fields: [{ id: 'FIRST', fromFile: '/example/.env' }, { id: 'SECOND', fromFile: '/example/.env' }] },
      accept: async (id, value) => { writes.push(id + ':' + (typeof value === 'string' ? 'typed' : 'file')); return { ok: true, message: 'saved' }; },
    });
    const page = await browser.newPage({ javaScriptEnabled: false });
    try {
      await page.goto(await opened.promise);
      await page.getByLabel('FIRST', { exact: true }).fill('replacement');
      await page.getByLabel('FIRST', { exact: true }).press('Enter');
      expect(writes).toEqual([]);
      await page.locator('[name=save][value=FIRST]').click();
      await page.locator('[name=fromfile][value=SECOND]').click();
      await page.getByRole('heading', { name: 'Keys saved' }).waitFor();
      expect(writes).toEqual(['FIRST:typed', 'SECOND:file']);
      expect((await result).status).toBe('connected');
    } finally { await page.close(); }
  });

  it('keeps a key copy pending through a second click and permits a retry after rejection', async () => {
    const opened = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const attempts: string[] = [];
    const result = servePastePage({
      key: 'browser-test-copy', provider: 'test', scope: 'staging', waitMs: 15000, openBrowser: opened.resolve,
      spec: { confirmCopy: true, tabTitle: 'Example', titleHtml: 'Example', leadHtml: '', rows: [], agent: 'Codex',
        storedWhere: 'Test', done: { title: 'Complete', note: '' } },
      accept: async value => {
        attempts.push(value);
        if (attempts.length === 1) { await release.promise; return { ok: false, error: 'Rejected' }; }
        return { ok: true, message: 'Saved' };
      },
    });
    const page = await browser.newPage();
    try {
      const url = await opened.promise;
      await page.goto(url);
      await page.evaluate("document.querySelector('form').requestSubmit()");
      await page.getByRole('alert').waitFor();
      expect(attempts).toEqual([]);
      await page.goto(url);
      const pending = await page.evaluate(`(() => {
        const button = document.querySelector('button[type=submit]');
        let submissions = 0;
        button.form.addEventListener('submit', () => submissions++);
        button.click();
        button.click();
        return { disabled: button.disabled, busy: button.getAttribute('aria-busy'), submissions };
      })()`);
      expect(pending).toEqual({ disabled: true, busy: 'true', submissions: 1 });
      release.resolve();
      await page.getByRole('alert').waitFor();
      expect(attempts).toEqual(['yes']);
      const retry = page.locator('button[type=submit]');
      await retry.click();
      await retry.waitFor({ state: 'detached' });
      expect(attempts).toEqual(['yes', 'yes']);
      expect((await result).status).toBe('connected');
    } finally { release.resolve(); await page.close(); }
  });

  it('shows progress on the native single-value form and allows a corrected value after rejection', async () => {
    const opened = Promise.withResolvers<string>();
    const checking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const attempts: string[] = [];
    const result = servePastePage({
      key: 'browser-test-single', provider: 'test', scope: 'staging', waitMs: 15000, openBrowser: opened.resolve,
      spec: { tabTitle: 'Add key', eyebrow: 'Staging', titleHtml: 'Add key', leadHtml: '', rows: [], agent: 'Codex',
        storedWhere: 'Saved locally', input: { label: 'Example key', button: 'Save', placeholder: '', missing: 'Enter a key' },
        done: { title: 'Key saved', note: '' } },
      accept: async value => {
        attempts.push(value);
        if (value === 'rejected') { checking.resolve(); await release.promise; return { ok: false, error: 'Check this key.' }; }
        return { ok: true, message: 'Saved' };
      },
    });
    const page = await browser.newPage();
    try {
      await page.goto(await opened.promise);
      await page.getByLabel('Example key').fill('rejected');
      // Inspect the outgoing document in the submit task, before native navigation commits.
      const observed = await page.evaluate(`(() => {
        const form = document.querySelector('form');
        form.requestSubmit();
        const state = { disabled: form.querySelector('button').disabled, readOnly: form.querySelector('input[type=password]').readOnly, status: document.querySelector('[role=status]')?.textContent };
        form.requestSubmit();
        return state;
      })()`);
      await checking.promise;
      expect(observed).toEqual({ disabled: true, readOnly: true, status: expect.stringMatching(/saving/i) });
      release.resolve();
      await page.getByRole('alert').waitFor();
      expect(await page.getByRole('button', { name: 'Save' }).isEnabled()).toBe(true);
      await page.getByLabel('Example key').fill('corrected');
      await page.getByLabel('Example key').press('Enter');
      await page.getByRole('heading', { name: 'Key saved' }).waitFor();
      expect(attempts).toEqual(['rejected', 'corrected']);
      expect((await result).status).toBe('connected');
    } finally { release.resolve(); await page.close(); }
  });
  it('announces when a plan approval is being saved and enables a retry after a failed request', async () => {
    const capability = randomBytes(32).toString('base64url');
    const item: ReviewArtifact = { kind: 'plan', id: 'test-plan', project: 'Example', title: 'Example plan',
      status: 'Awaiting approval', details: [], aliases: [], approval: { digest: 'ab'.repeat(32) } };
    let approvals = 0;
    const server = await startLocalReviewServer({ port: 0, capability, catalog: {
      list: () => [item], get: () => item, approve: () => {
        approvals++; item.status = 'Approved'; item.approval!.approvedAt = new Date().toISOString(); return item;
      },
    } });
    const page = await browser.newPage();
    const proceed = Promise.withResolvers<void>();
    try {
      await page.goto(server.origin + '/v/' + capability + '/r/test-plan');
      const back = page.getByRole('navigation').getByRole('link');
      expect(await page.locator('.review-approval a').count()).toBe(0);
      await back.click();
      await page.locator('a.record').waitFor();
      expect(approvals).toBe(0);
      await page.getByRole('link', { name: new RegExp(item.title) }).click();
      const button = page.locator('#approval').getByRole('button');
      const started = Promise.withResolvers<void>();
      let posts = 0;
      await page.route('**/approve', async route => {
        posts++; started.resolve(); await proceed.promise; await route.abort();
      });
      await button.click();
      await started.promise;
      const saving = await page.getByRole('status').innerText();
      expect(saving.trim()).toBeTruthy();
      expect(await button.getAttribute('aria-busy')).toBe('true');
      expect(await page.locator('#approval button').isDisabled()).toBe(true);
      expect(await page.locator('.review-approval a').count()).toBe(0);
      await page.evaluate("document.querySelector('form').requestSubmit()");
      proceed.resolve();
      await page.locator('#approval button:enabled').waitFor();
      const failed = await page.getByRole('status').innerText();
      expect(failed.trim()).toBeTruthy();
      expect(failed).not.toBe(saving);
      expect(posts).toBe(1);
      expect(await button.isEnabled()).toBe(true);
      expect(await back.isVisible()).toBe(true);
      await page.unroute('**/approve');
      await button.click();
      await page.locator('.decision time').waitFor();
      expect(await page.locator('#approval').count()).toBe(0);
      expect(approvals).toBe(1);
    } finally { proceed.resolve(); await page.close(); await server.close(); }
  });
});
