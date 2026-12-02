const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron');
const { Worker } = require('node:worker_threads');
const path = require('node:path');
const { realpath, writeFile, readFile } = require('node:fs/promises');

let win, worker, active, selectedRoot, lastPreview, lastHistory = [], sequence = 0, closing = false;
const pending = new Map();
const index = path.join(__dirname, 'ui', 'index.html');
const profileDirectory = app.commandLine.getSwitchValue('user-data-dir');
if (profileDirectory) app.setPath('userData', path.resolve(profileDirectory));
else if (!app.isPackaged && process.env.SHIGUANG_TEST_DATA) app.setPath('userData', process.env.SHIGUANG_TEST_DATA);

function run(action, data = {}) {
  if (active) return Promise.reject(new Error('有任务正在运行，请等待或停止任务'));
  const id = ++sequence, cancelBuffer = new SharedArrayBuffer(4);
  active = { id, cancel: new Int32Array(cancelBuffer) };
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, action, root: selectedRoot, ...data, cancelBuffer });
  });
}

async function settings() {
  try { return JSON.parse(await readFile(path.join(app.getPath('userData'), 'settings.json'), 'utf8')); }
  catch { return { limit: 100, earliest: '1990-01-01' }; }
}

function requireRoot() { if (!selectedRoot) throw new Error('请先选择文件夹'); }
function register(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('无效的窗口请求');
    return handler(...args);
  });
}

app.whenReady().then(() => {
  worker = new Worker(path.join(__dirname, 'worker.mjs'));
  worker.on('message', message => {
    const task = pending.get(message.id);
    if (!task) return;
    if (message.progress) { if (!win.isDestroyed()) win.webContents.send('organizer:progress', message.progress); return; }
    pending.delete(message.id); active = undefined;
    if (message.error) task.reject(new Error(message.error)); else task.resolve(message.result);
    if (closing) { win.destroy(); app.quit(); }
  });
  worker.on('error', error => {
    for (const task of pending.values()) task.reject(error);
    pending.clear(); active = undefined;
    dialog.showErrorBox('整理任务异常', '请重启应用。已移动的文件可通过历史记录恢复。\n' + error.message);
    if (closing) { win.destroy(); app.quit(); }
  });
  win = new BrowserWindow({ width: 1240, height: 860, minWidth: 940, minHeight: 700, show: !process.env.SHIGUANG_TEST_ROOT || app.isPackaged,
    title: '拾光整理', icon: path.join(__dirname, 'assets', 'icon.png'), backgroundColor: '#f6f7f4', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  win.on('close', event => {
    if (!active || closing) return;
    event.preventDefault();
    const choice = dialog.showMessageBoxSync(win, { type: 'question', title: '任务尚未结束', message: '停止任务并退出？',
      detail: '会等待当前文件安全处理完毕。已完成的移动可在历史记录中撤销。', buttons: ['继续任务', '停止并退出'], defaultId: 0, cancelId: 0 });
    if (choice === 1) { closing = true; Atomics.store(active.cancel, 0, 1); }
  });
  register('organizer:settings', settings);
  register('organizer:folder', async () => {
    if (active) throw new Error('任务运行时不能更换文件夹');
    const result = await dialog.showOpenDialog(win, { title: '选择照片与视频所在文件夹', properties: ['openDirectory'] });
    if (result.canceled) return selectedRoot ?? null;
    selectedRoot = await realpath(result.filePaths[0]); lastPreview = undefined; lastHistory = [];
    return selectedRoot;
  });
  // Used only by the local automated UI test, never enabled in the distributable.
  if (!app.isPackaged && process.env.SHIGUANG_TEST_ROOT) selectedRoot = process.env.SHIGUANG_TEST_ROOT;
  register('organizer:root', () => selectedRoot ?? null);
  register('organizer:preview', async options => {
    requireRoot(); lastPreview = undefined;
    lastPreview = await run('preview', { options });
    await writeFile(path.join(app.getPath('userData'), 'settings.json'), JSON.stringify(lastPreview.options), 'utf8');
    return lastPreview;
  });
  register('organizer:organize', async planId => {
    requireRoot();
    if (active) throw new Error('请等待当前任务结束');
    if (!lastPreview || lastPreview.id !== planId) throw new Error('请先扫描预览');
    const detail = `将移动 ${lastPreview.totals.moves} 个文件。已有同名文件不会覆盖，可从历史记录撤销。` +
      (lastPreview.warnings.length ? `\n有 ${lastPreview.warnings.length} 个异常日期，请确认预览中的日期。` : '');
    if (!process.env.SHIGUANG_TEST_CONFIRM || app.isPackaged) {
      const result = await dialog.showMessageBox(win, { type: 'question', title: '确认整理', message: '按预览结果开始整理？',
        detail, buttons: ['取消', '开始整理'], defaultId: 0, cancelId: 0 });
      if (result.response !== 1) return { dismissed: true };
    }
    const id = lastPreview.id; lastPreview = undefined;
    return run('organize', { planId: id });
  });
  register('organizer:history', async () => { requireRoot(); lastHistory = await run('history'); return lastHistory; });
  register('organizer:undo', async name => {
    requireRoot();
    if (active) throw new Error('请等待当前任务结束');
    const batch = lastHistory.find(item => item.remaining);
    if (!batch || batch.name !== name) throw new Error('请先刷新历史记录');
    if (!process.env.SHIGUANG_TEST_CONFIRM || app.isPackaged) {
      const result = await dialog.showMessageBox(win, { type: 'question', title: '撤销最近一批', message: `恢复 ${batch.remaining} 个文件到整理前的位置？`,
        detail: '已修改的文件和同名冲突会保留，不会覆盖。', buttons: ['取消', '撤销整理'], defaultId: 0, cancelId: 0 });
      if (result.response !== 1) return { dismissed: true };
    }
    lastPreview = undefined;
    return run('undo', { name });
  });
  register('organizer:cancel', () => { if (active) Atomics.store(active.cancel, 0, 1); return true; });
  register('organizer:open', async logs => {
    requireRoot();
    const target = logs ? path.join(selectedRoot, '照片整理日志') : selectedRoot;
    const error = await shell.openPath(target); if (error) throw new Error(error);
  });
  win.loadFile(index);
});
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => worker?.terminate());
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
