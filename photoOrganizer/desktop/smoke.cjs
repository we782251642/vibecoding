const { _electron: electron } = require('playwright');
const { mkdtemp, mkdir, writeFile, readFile, readdir, rm, utimes } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

(async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'shiguang-ui-'));
  const data = await mkdtemp(path.join(os.tmpdir(), 'shiguang-app-'));
  const env = { ...process.env, SHIGUANG_TEST_ROOT: root, SHIGUANG_TEST_DATA: data, SHIGUANG_TEST_CONFIRM: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  let app;
  try {
    const project = path.resolve(__dirname, '..');
    const screenshots = path.join(project, 'artifacts'); await mkdir(screenshots, { recursive: true });
    const packaged = process.env.SHIGUANG_PACKAGED_PATH;
    app = await electron.launch({ args: packaged ? [`--user-data-dir=${data}`] : [project], ...(packaged ? { executablePath: packaged } : {}), env });
    if (packaged) await app.evaluate(({ app, dialog }, values) => {
      app.setPath('userData', values.data);
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [values.root] });
      dialog.showMessageBox = async () => ({ response: 1 });
    }, { root, data });
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.locator('#scan').waitFor();
    if (packaged) await page.locator('#choose-folder').click();
    await page.waitForFunction(() => !document.getElementById('scan').disabled);
    await page.screenshot({ path: path.join(screenshots, 'desktop-home.png'), fullPage: true });
    await writeFile(path.join(root, '照片.jpg'), 'photo fixture');
    await writeFile(path.join(root, '视频.mp4'), 'video fixture');
    const date = new Date(2026, 0, 5, 12);
    await utimes(path.join(root, '照片.jpg'), date, date);
    await utimes(path.join(root, '视频.mp4'), date, date);
    await page.locator('#scan').click();
    await page.waitForFunction(() => document.getElementById('stat-photos').textContent === '1');
    await page.locator('.group summary').first().click();
    await page.screenshot({ path: path.join(screenshots, 'desktop-preview.png'), fullPage: true });
    assert.equal(await page.locator('#stat-moves').textContent(), '2');
    await page.locator('#start').click();
    await page.waitForFunction(() => document.getElementById('notice').textContent.includes('已移动 2 个文件'));
    assert.equal(await readFile(path.join(root, '2026', '01', '2026-01-05', '照片', '照片.jpg'), 'utf8'), 'photo fixture');
    await page.locator('[data-view="history"]').click();
    await page.locator('[data-undo]').waitFor();
    await page.screenshot({ path: path.join(screenshots, 'desktop-history.png'), fullPage: true });
    await page.locator('[data-undo]').click();
    await page.waitForFunction(() => document.getElementById('notice').textContent.includes('已恢复 2 个文件'));
    assert.equal(await readFile(path.join(root, '照片.jpg'), 'utf8'), 'photo fixture');
    assert.equal(await readFile(path.join(root, '视频.mp4'), 'utf8'), 'video fixture');
    assert.equal((await readdir(root)).filter(name => name.endsWith('.jpg')).length, 1);
    assert.deepEqual(errors, []);
    console.log('桌面界面验证通过：启动、扫描预览、整理、历史记录、撤销。截图：' + screenshots);
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true }); await rm(data, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
