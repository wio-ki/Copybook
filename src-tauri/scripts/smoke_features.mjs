// Runs against a local Vite dev server; uses Windows' installed Edge, no browser download.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';

const base = process.env.COPYBOOK_TEST_URL ?? 'http://127.0.0.1:1424';
const server = process.env.COPYBOOK_TEST_URL
  ? null
  : spawn(
      process.execPath,
      ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '1424', '--strictPort'],
      { stdio: 'ignore', windowsHide: true },
    );
if (server) {
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      ready = (await fetch(base + '/panel.html', { signal: AbortSignal.timeout(2000) })).ok;
    } catch {
      /* Starting the local server. */
    }
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!ready) {
    server.kill();
    throw new Error('UI test server did not start');
  }
}
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--no-proxy-server'] });
const errors = [];
mkdirSync('.review/shots/v140', { recursive: true });
mkdirSync('.review/shots/v150', { recursive: true });
async function open(url, viewport = { width: 384, height: 576 }, prepare) {
  const context = await browser.newContext({
    viewport,
    locale: 'zh-CN',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  await prepare?.(page);
  await page.goto(base + url, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.locator('.panel, .settings').waitFor({ timeout: 90000 });
  return { context, page };
}
async function backend(page, fn) {
  return page.evaluate(fn);
}
try {
  {
    const { context, page } = await open('/panel.html?lang=zh-CN');
    await page.locator('.row').first().waitFor();
    await backend(page, async () => {
      const b = await (await import('/src/shared/api.ts')).getBackend();
      window.__pastes = [];
      b.pasteItems = async (ids) => {
        window.__pastes.push(ids);
        return { pasted: true, reason: null };
      };
      b.pasteItem = async (id) => {
        window.__pastes.push(id);
        return { pasted: true, reason: null };
      };
    });
    const text = page.locator('.row--text').first();
    const url = page.locator('.row').filter({ has: page.locator('.row-url') }).first();
    const image = page.locator('.row--image').first();
    const id = (locator) => locator.evaluate((el) => Number(el.id.slice(5)));
    await text.dblclick();
    await url.click({ modifiers: ['Control'] });
    await image.click();
    await text.click();
    await page.getByText('已选 3 条', { exact: true }).waitFor();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '多选', exact: true }).click();
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(() => window.__pastes), [
      await id(text), [await id(url), await id(image), await id(text)],
    ]);
    await context.close();
    console.log('Double-click pastes once. Enter submits mixed selections in click order and ignores empty selections.');
  }
  {
    const { context, page } = await open('/panel.html?lang=zh-CN');
    await page.locator('.row').first().waitFor();
    await backend(page, async () => {
      const b = await (await import('/src/shared/api.ts')).getBackend();
      window.__pasteCalls = 0;
      b.pasteItems = async (ids) => {
        window.__allPasted = ids;
        return { pasted: true, reason: null };
      };
      b.pasteItem = async () => {
        window.__pasteCalls++;
        return { pasted: true, reason: null };
      };
    });
    await page
      .locator('.row')
      .nth(0)
      .click({ modifiers: ['Control'] });
    await page
      .locator('.row')
      .nth(2)
      .click({ modifiers: ['Shift'] });
    await page.getByText('已选 3 条', { exact: true }).waitFor();
    const unchecked = page.locator('.row--multi[aria-selected="false"]').first();
    assert.equal(await unchecked.locator('.selection-cookie').count(), 1);
    assert.equal(await unchecked.locator('.cookie-crumbs, .stamp').count(), 0);
    assert.equal(await page.locator('.row--multi[aria-selected="true"] .cookie-crumbs').count(), 3);
    await page.screenshot({ path: '.review/shots/v140/multiselect.png' });
    await page.locator('.row').nth(3).dblclick();
    assert.equal(await page.evaluate(() => window.__pasteCalls), 0);
    await page.locator('.selection-bar').getByRole('button', { name: '全选结果', exact: true }).click();
    const total = await backend(
      page,
      async () => (await (await import('/src/shared/api.ts')).api.getStats()).total,
    );
    await page.getByText(`已选 ${total} 条`, { exact: true }).waitFor();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__allPasted?.length > 0);
    assert.equal(await page.evaluate(() => window.__allPasted.length), total);
    await page.locator('.selection-bar').getByRole('button', { name: '删除', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
    await page.getByRole('button', { name: '撤销', exact: true }).waitFor();
    assert.equal(
      await backend(page, async () => (await (await import('/src/shared/api.ts')).api.getStats()).total),
      0,
    );
    await page.getByRole('button', { name: '撤销', exact: true }).click();
    await page.locator('.row').first().waitFor();
    assert.equal(
      await backend(page, async () => (await (await import('/src/shared/api.ts')).api.getStats()).total),
      total,
    );
    await context.close();
    console.log(
      'Multi-select: Ctrl/Shift selection, select all, batch delete, undo, no accidental double-click paste',
    );
  }
  {
    const { context, page } = await open('/panel.html?lang=zh-CN');
    await page.locator('.row').first().waitFor();
    await page.getByRole('tab', { name: '文本', exact: true }).click();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.row')].every((e) => e.classList.contains('row--text')),
    );
    await page
      .locator('.row')
      .nth(0)
      .click({ modifiers: ['Control'] });
    await page.locator('.row').nth(1).click();
    await page.keyboard.press('Control+c');
    const preview = page.getByRole('textbox', { name: '合并预览', exact: true });
    await page.waitForFunction(() => !document.querySelector('dialog textarea').value.includes('正在加载'));
    const first = await preview.inputValue();
    assert.ok(first.length > 10);
    await page.getByLabel('反转所选顺序', { exact: true }).check();
    await page.waitForFunction(
      (old) =>
        document.querySelector('dialog textarea').value !== old &&
        !document.querySelector('dialog textarea').value.includes('正在加载'),
      first,
    );
    await page.getByRole('dialog').getByRole('button', { name: '复制', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.ok((await page.evaluate(() => navigator.clipboard.readText())).length > 10);
    await backend(page, async () => (await import('/src/shared/api.ts')).api.createGroup('工作/项目'));
    await page.locator('.selection-bar').getByRole('button', { name: '移至文件夹', exact: true }).click();
    await page.getByLabel('目标文件夹', { exact: true }).selectOption('工作/项目');
    await page.getByRole('dialog').getByRole('button', { name: '移动', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.locator('.row-group').first().waitFor();
    await page.getByRole('tab', { name: '收藏', exact: true }).click();
    await page.locator('[data-folder="工作"] .folder-open').click();
    await page.locator('[data-folder="工作/项目"] .folder-open').click();
    await page.getByRole('button', { name: '筛选', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.row').length === 2);
    await page.screenshot({ path: '.review/shots/v140/group-filter.png' });
    await page.getByLabel('来源应用', { exact: true }).selectOption({ label: 'Windows Terminal' });
    await page.waitForFunction(() => document.querySelectorAll('.row').length === 1);
    await page.getByLabel('结束日期', { exact: true }).fill('2000-01-01');
    await page.waitForFunction(() => document.querySelectorAll('.row').length === 0);
    await page.getByRole('button', { name: '重置', exact: true }).click();
    await page.locator('.row').first().waitFor();
    await page.locator('.search input').focus();
    await page.keyboard.press('Tab');
    await page.waitForFunction(() => document.querySelectorAll('.row').length === 45);
    assert.equal(await page.getByRole('tab', { name: '全部', exact: true }).getAttribute('aria-selected'), 'true');
    await page.keyboard.press('Alt+Enter');
    await page.locator('.detail').waitFor();
    await page.keyboard.press('Tab');
    assert.equal(await page.getByRole('tab', { name: '全部', exact: true }).getAttribute('aria-selected'), 'true');
    await page.keyboard.press('Escape');
    await page.locator('.detail').waitFor({ state: 'hidden' });
    await context.close();
    console.log(
      'Merge: full preview, reverse order, clipboard copy; folders: move and navigate; source/time filters combine',
    );
  }
  {
    const { context, page } = await open('/panel.html?lang=zh-CN');
    await page.locator('.row').first().waitFor();
    assert.equal(await page.getByRole('button', { name: '分组', exact: true }).count(), 0);
    await page.getByRole('tab', { name: '收藏', exact: true }).click();
    const create = async (name) => {
      await page.getByRole('button', { name: '新建文件夹', exact: true }).click();
      await page.getByLabel('文件夹名称', { exact: true }).fill(name);
      await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
    };
    const enter = async (path) => page.locator(`[data-folder="${path}"] .folder-open`).click();
    const action = async (path, label) => {
      await page.locator(`[data-folder="${path}"] > .icon-btn`).click();
      await page.getByRole('menuitem', { name: label }).click();
    };
    await create('工作');
    await action('工作', '新建子文件夹');
    await page.getByLabel('文件夹名称', { exact: true }).fill('项目');
    await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await enter('工作');
    await enter('工作/项目');
    await create('资料');
    // Empty folders must still permit category switching, clearing the folder scope.
    await page.waitForFunction(() => document.querySelectorAll('.row').length === 0);
    await page.locator('.search input').focus();
    await page.keyboard.press('Tab');
    await page.waitForFunction(() => document.querySelectorAll('.row').length === 45);
    await page.keyboard.press('Shift+Tab');
    await enter('工作');
    await enter('工作/项目');
    const movedIds = await backend(page, async () => {
      const api = (await import('/src/shared/api.ts')).api;
      const { items } = await api.listItems({ query: '', filter: 'text', offset: 0, limit: 2 });
      const ids = items.map((i) => i.id);
      await api.setItemGroup(ids, '工作/项目/资料');
      return ids;
    });
    await enter('工作/项目/资料');
    await page.waitForFunction(() => document.querySelectorAll('.row').length === 2);
    await page.getByRole('button', { name: '多选', exact: true }).click();
    await page.getByRole('button', { name: '全选结果', exact: true }).click();
    await page.getByText('已选 2 条', { exact: true }).waitFor();
    await page.getByRole('button', { name: '移至文件夹', exact: true }).click();
    await page.getByLabel('目标文件夹', { exact: true }).selectOption('工作/项目');
    await page.getByRole('dialog').getByRole('button', { name: '移动', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelectorAll('.row').length === 0);
    await page.getByRole('button', { name: '返回上一级', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.row').length === 2);
    await page.screenshot({ path: '.review/shots/v150/nested-folders.png' });
    await page.getByRole('navigation', { name: '收藏目录' }).getByRole('button', { name: '收藏', exact: true }).click();
    await action('工作', '重命名');
    await page.getByLabel('文件夹名称', { exact: true }).fill('办公');
    await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.locator('[data-folder="办公"]').waitFor();
    assert.ok((await backend(page, async () => (await import('/src/shared/api.ts')).api.listGroups())).includes('办公/项目/资料'));
    await create('归档');
    await action('办公', '移动文件夹');
    await page.getByLabel('目标目录', { exact: true }).selectOption('归档');
    await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await enter('归档');
    await page.locator('[data-folder="归档/办公"]').waitFor();
    await page.getByRole('button', { name: '返回上一级', exact: true }).click();
    await action('归档', '移除文件夹');
    await page.getByRole('dialog').getByRole('button', { name: '移除', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    const result = await page.evaluate(async (ids) => {
      const api = (await import('/src/shared/api.ts')).api;
      return Promise.all(ids.map((id) => api.getItem(id)));
    }, movedIds);
    assert.ok(result.every((i) => i.favorite && i.group == null));
    assert.deepEqual(await backend(page, async () => (await import('/src/shared/api.ts')).api.listGroups()), []);
    await context.close();
    console.log('Folders: create empty folders, three levels, breadcrumbs, batch moves, subtree rename/move/remove preserve favorites');
  }
  {
    const { context, page } = await open('/panel.html?lang=zh-CN&empty=1', { width: 320, height: 420 });
    await backend(page, async () => {
      const api = (await import('/src/shared/api.ts')).api;
      await api.createGroup('常用/回复');
    });
    await page.getByRole('tab', { name: '收藏', exact: true }).click();
    await page.locator('[data-folder="常用"] .folder-open').click();
    await page.locator('[data-folder="常用/回复"] .folder-open').click();
    const editor = page.getByRole('dialog');
    const snippet = editor.getByRole('textbox', { name: '片段内容' });
    await page.getByRole('button', { name: '新建片段', exact: true }).click();
    await snippet.fill('第一条常用回复');
    await snippet.press('Control+Enter');
    await page.getByText('第一条常用回复', { exact: true }).waitFor();
    await page.locator('.search input').focus();
    await page.keyboard.press('Control+n');
    await snippet.fill('第二条常用回复');
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByText('第二条常用回复', { exact: true }).waitFor();
    await page.locator('.row').filter({ hasText: '第一条常用回复' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '编辑片段', exact: false }).click();
    assert.equal(await snippet.inputValue(), '第一条常用回复');
    await snippet.fill('第一条已编辑');
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByText('第一条已编辑', { exact: true }).waitFor();
    await page.locator('.search input').focus();
    await page.keyboard.press('Alt+ArrowUp');
    await page.waitForFunction(() => document.querySelector('.row')?.textContent.includes('第一条已编辑'));
    await page.getByRole('button', { name: '返回上一级', exact: true }).click();
    await page.locator('[data-folder="常用/回复"] .folder-open').click();
    await page.waitForFunction(() => document.querySelector('.row')?.textContent.includes('第一条已编辑'));
    await page.locator('.row').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: '下移', exact: false }).click();
    await page.waitForFunction(() => document.querySelector('.row')?.textContent.includes('第二条常用回复'));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await context.close();
    console.log('Favorite snippets: create in a nested folder, edit, reorder by shortcut and menu, keep order on re-entry');
  }
  for (const lang of ['zh-CN', 'en-US']) {
    for (const width of [320, 384, 480]) {
      const { context, page } = await open(`/panel.html?lang=${lang}`, { width, height: 576 });
      await page.locator('.row').first().waitFor();
      await backend(page, async () => {
        const api = (await import('/src/shared/api.ts')).api;
        await api.createGroup('工作文件夹名称测试'.repeat(4).slice(0, 40) + '/项目/资料');
      });
      await page.getByRole('tab', { name: lang === 'zh-CN' ? '收藏' : 'Starred', exact: true }).click();
      await page.locator('.folder-open').first().waitFor();
      await page.waitForFunction(() => document.querySelectorAll('.row').length === 2);
      await page.screenshot({ path: `.review/shots/v150/folders-${lang}-${width}.png` });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      assert.equal(await page.getByRole('button', { name: lang === 'zh-CN' ? '分组' : 'Groups', exact: true }).count(), 0);
      await page.locator('.folder-open').first().click();
      await page.waitForFunction(() => document.querySelectorAll('.row').length === 0);
      await page.screenshot({ path: `.review/shots/v150/folders-nested-${lang}-${width}.png` });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await context.close();
    }
  }
  for (const lang of ['zh-CN', 'en-US']) {
    const { context, page } = await open(`/settings.html?lang=${lang}#data`, { width: 760, height: 650 });
    await page.locator('.webdav-backup').waitFor();
    const passwords = page.locator('.webdav-backup input[type=password]');
    assert.equal(await passwords.count(), 3);
    const fields = page.locator('.backup-fields input');
    await fields.nth(0).fill('https://dav.example.com/Copybook/');
    await fields.nth(1).fill('demo');
    await fields.nth(2).fill('server-secret');
    await fields.nth(3).fill('backup-secret');
    await fields.nth(4).fill('backup-secret');
    assert.ok(!(await page.evaluate(() => localStorage.getItem('copybook.webdav') ?? '')).includes('secret'));
    await page.screenshot({ path: `.review/shots/v140/webdav-${lang}.png` });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await context.close();
  }
  {
    const vault = new Map();
    const uploads = [];
    const { context, page } = await open('/settings.html#data', { width: 760, height: 650 }, async (page) => {
      await page.exposeFunction('testTauriInvoke', (cmd, args) => {
        const connection = args?.connection;
        const key = (kind) => JSON.stringify([connection.url, connection.username, kind]);
        switch (cmd) {
          case 'plugin:event|listen': return 1;
          case 'plugin:event|unlisten': return;
          case 'webdav_password_status': return { access: vault.has(key('access')), encryption: vault.has(key('encryption')) };
          case 'webdav_save_password':
            assert.equal(connection.password, '');
            if (args.value === null) vault.delete(key(args.kind));
            else vault.set(key(args.kind), args.value);
            return;
          case 'webdav_backup':
            assert.ok(vault.has(key('access')));
            if (args.password) vault.set(key('encryption'), args.password);
            else assert.ok(vault.has(key('encryption')));
            uploads.push([connection.password, args.password]);
            return { name: 'copybook', bytes: 42, legacy: false, passwordSaved: args.password ? true : null };
          default: throw { code: 'internal' };
        }
      });
      await page.addInitScript(() => {
        window.__TAURI_INTERNALS__ = { invoke: window.testTauriInvoke, transformCallback: () => 1 };
        window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
      });
    });
    const fields = page.locator('.backup-fields input');
    await fields.nth(0).fill('https://example.invalid/dav/');
    await fields.nth(1).fill('fixture-user');
    await fields.nth(2).fill('fixture-access');
    await page.getByRole('button', { name: '记住 WebDAV 密码', exact: true }).click();
    await page.getByRole('button', { name: '忘记 WebDAV 密码', exact: true }).waitFor();
    await fields.nth(3).fill('fixture-encryption');
    await fields.nth(4).fill('fixture-encryption');
    await page.getByRole('button', { name: '创建加密备份', exact: true }).click();
    await page.getByText('加密备份已上传，密码已保存在本机', { exact: true }).waitFor();
    await page.getByRole('button', { name: '忘记备份密码', exact: true }).waitFor();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '忘记备份密码', exact: true }).waitFor();
    for (const field of await page.locator('.webdav-backup input[type=password]').all()) {
      assert.equal(await field.inputValue(), '');
    }
    await page.getByRole('button', { name: '创建加密备份', exact: true }).click();
    await page.getByText('加密备份已上传', { exact: true }).waitFor();
    await page.getByRole('button', { name: '创建加密备份', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.webdav-backup > .btn--primary').disabled);
    assert.equal(await page.locator('.backup-restore option').count(), 1);
    assert.deepEqual(uploads, [['', 'fixture-encryption'], ['', ''], ['', '']]);
    const browserStorage = await page.evaluate(() => localStorage.getItem('copybook.webdav') ?? '');
    assert.ok(!browserStorage.includes('fixture-access') && !browserStorage.includes('fixture-encryption'));
    await page.getByRole('button', { name: '忘记备份密码', exact: true }).click();
    await page.getByRole('button', { name: '忘记备份密码', exact: true }).waitFor({ state: 'hidden' });
    assert.ok(await page.getByRole('button', { name: '创建加密备份', exact: true }).isDisabled());
    await context.close();
  }
  assert.deepEqual(errors, []);
  console.log('WebDAV UI: automatic password save after upload, blank-field reuse after reload, forget, and no passwords in browser storage');
} finally {
  await browser.close();
  server?.kill();
}
