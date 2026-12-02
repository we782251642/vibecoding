const api = window.organizer;
const $ = id => document.getElementById(id);
let root, plan, busy = false, view = 'organize', batches = [];
const titles = { organize: ['把散落的时光，整理好。', '先预览，再归档。每一次整理，都可以回到原点。'],
  history: ['每一次整理，都有迹可循。', '查看归档历史，或将最近一批文件恢复到原位置。'],
  help: ['简单几步，让回忆有序。', '了解分类规则、扫描范围，以及如何安全撤销。'] };

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function notice(text, type = '') { $('notice').textContent = text; $('notice').className = type; $('notice').hidden = !text; }
function controls() {
  $('choose-folder').disabled = busy;
  $('scan').disabled = busy || !root;
  $('start').disabled = busy || !plan?.totals.moves;
  $('open-folder').disabled = !root;
  $('open-logs').disabled = busy || !root;
  $('refresh-history').disabled = busy || !root;
  $('limit').disabled = busy; $('earliest').disabled = busy;
  document.querySelectorAll('.nav').forEach(node => { node.disabled = busy; });
  document.querySelectorAll('[data-undo]').forEach(node => { node.disabled = busy; });
}
function clearPlan() {
  plan = undefined;
  for (const key of ['photos', 'videos', 'moves', 'warnings']) $(`stat-${key}`).textContent = '—';
  $('groups').replaceChildren(); $('groups').hidden = true; $('empty').hidden = false;
  $('warnings').hidden = true; $('group-count').textContent = '尚未扫描';
  $('ready-label').textContent = root ? '点击扫描，查看将如何归档' : '准备好后，从选择文件夹开始';
  $('ready-description').textContent = '已分类的文件也会参与计数，不覆盖同名文件。';
  controls();
}
function setRoot(value) {
  root = value;
  $('folder-path').textContent = value || '选择一个照片与视频所在的文件夹';
  $('folder-path').title = value || '';
  batches = []; clearPlan();
}
function progress(data) {
  $('task-title').textContent = data.phase;
  $('task-count').textContent = data.total ? `${data.completed} / ${data.total}` : '';
  $('progress').value = data.total ? Math.min(100, data.completed / data.total * 100) : 0;
  $('task-file').textContent = data.file || '正在处理…';
}
async function task(label, operation) {
  if (busy) return;
  busy = true; controls(); notice('');
  $('result-errors').hidden = true; $('task').hidden = false;
  $('task-title').textContent = label; $('task-count').textContent = '';
  $('task-file').textContent = '正在准备…'; $('progress').value = 0;
  $('cancel').disabled = false; $('cancel').textContent = '停止任务';
  try { return await operation(); }
  catch (error) { notice(error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''), 'error'); }
  finally { busy = false; $('task').hidden = true; controls(); }
}

function renderPlan(value) {
  plan = value;
  for (const key of ['photos', 'videos', 'moves', 'warnings']) $(`stat-${key}`).textContent = value.totals[key].toLocaleString();
  $('empty').hidden = value.groups.length > 0; $('groups').hidden = !value.groups.length;
  $('group-count').textContent = `${value.groups.length} 个分组`;
  const fragment = document.createDocumentFragment();
  for (const group of value.groups) {
    const details = element('details', undefined, 'group'), summary = element('summary');
    summary.append(element('span', `▸  ${group.directory.replaceAll('\\', ' / ')}`, 'path'),
      element('span', `${group.photos} 张照片 · ${group.videos} 个视频`, 'counts'));
    details.append(summary);
    details.addEventListener('toggle', () => {
      if (!details.open || details.childElementCount > 1) return;
      const list = element('div', undefined, 'file-list');
      list.append(element('p', group.videos ? '此分组分别放入「照片」「视频」子文件夹' : '此分组没有视频，照片直接存放在日期文件夹中'));
      for (const file of group.files.slice(0, 200)) {
        const row = element('div', undefined, 'file-row'), name = element('span', file.name);
        name.title = file.source;
        row.append(name, element('span', file.date), element('span', file.type === 'video' ? '视频 · 修改时间' : file.dateSource));
        list.append(row);
      }
      if (group.files.length > 200) list.append(element('p', `还有 ${group.files.length - 200} 个文件，整理时会全部处理。`));
      details.append(list);
    });
    fragment.append(details);
  }
  $('groups').replaceChildren(fragment);
  $('warnings').hidden = !value.warnings.length;
  $('warning-count').textContent = `（${value.warnings.length} 个）`;
  $('warning-list').replaceChildren(...value.warnings.slice(0, 500).map(warning => {
    const row = element('div', undefined, 'warning-row');
    row.append(element('strong', warning.file), element('span', `${warning.date} · ${warning.source} · ${warning.reason}`));
    return row;
  }));
  if (value.warnings.length > 500) $('warning-list').append(element('p', '界面仅显示前 500 条，全部异常日期会在整理日志中保留。'));
  $('ready-label').textContent = value.totals.moves ? `将移动 ${value.totals.moves} 个文件，其余保持原位置` : '所有文件已在正确位置，无需移动';
  $('ready-description').textContent = value.warnings.length ? `有 ${value.warnings.length} 个异常日期，请检查后再开始。` : '预览后文件若发生变化，会要求重新扫描。';
  if (!value.totals.files) notice('这个文件夹中没有可识别的照片或视频。自定义子文件夹不会自动递归扫描。');
  controls();
}

function renderErrors(errors = []) {
  $('result-errors').hidden = !errors.length;
  $('error-list').replaceChildren(...errors.map(item => element('div', `${item.file}：${item.error}`, 'warning-row')));
}
function outcome(result, undo = false) {
  if (!result || result.dismissed) return;
  plan = undefined;
  const text = undo ? `已恢复 ${result.restored} 个文件` : `已移动 ${result.moved} 个文件`;
  notice(`${result.cancelled ? '任务已停止。' : '处理完成。'}${text}，未完成 ${result.failed} 个。${result.cancelled ? '已完成的移动可在历史记录中撤销。' : ''}`,
    result.failed || result.cancelled ? 'warning' : '');
  renderErrors(result.errors);
  $('ready-label').textContent = '本次任务已结束';
  $('ready-description').textContent = '添加新文件或继续整理时，请重新扫描。';
}

async function loadHistory() {
  if (!root) { $('history-list').replaceChildren(element('div', '请先选择媒体文件夹，再查看整理记录。', 'empty')); return; }
  const value = await task('读取历史记录', () => api.history());
  if (!value) return;
  batches = value;
  const latest = value.find(item => item.remaining);
  let newerCorrupt = false;
  const fragment = document.createDocumentFragment();
  for (const batch of value) {
    const card = element('article', undefined, 'history-card'), top = element('div', undefined, 'history-top'), info = element('div');
    info.append(element('h3', batch.date || batch.name), element('p', batch.error ? `日志无法读取：${batch.error}` : batch.legacy ? '旧版记录缺少自动撤销信息' :
      `移动 ${batch.moved} 个 · 已恢复 ${batch.restored} 个 · ${batch.complete ? '已撤销' : `可恢复 ${batch.remaining} 个`}`));
    top.append(info);
    if (batch === latest && !newerCorrupt) {
      const button = element('button', '撤销最近一批', 'secondary'); button.dataset.undo = batch.name;
      button.addEventListener('click', async () => {
        const result = await task('撤销整理', () => api.undo(batch.name));
        // Refresh history first, then keep the outcome message visible.
        if (result && !result.dismissed) { await loadHistory(); outcome(result, true); }
      });
      top.append(button);
    }
    if (batch.error) newerCorrupt = true;
    card.append(top, element('p', batch.name, 'journal'));
    if (batch.examples?.length) {
      const details = element('details'), summary = element('summary', '查看恢复位置示例'); details.append(summary);
      for (const item of batch.examples) details.append(element('div', `${item.destination} → ${item.source}`));
      card.append(details);
    }
    fragment.append(card);
  }
  if (!value.length) fragment.append(element('div', '还没有整理记录。完成一次整理后，将在这里显示。', 'empty'));
  $('history-list').replaceChildren(fragment); controls();
}

document.querySelectorAll('.nav').forEach(button => button.addEventListener('click', async () => {
  view = button.dataset.view;
  document.querySelectorAll('.nav').forEach(node => node.classList.toggle('active', node === button));
  document.querySelectorAll('.view').forEach(node => { node.hidden = node.id !== `view-${view}`; });
  $('page-title').textContent = titles[view][0]; $('page-description').textContent = titles[view][1];
  if (view === 'history') await loadHistory();
}));
$('choose-folder').addEventListener('click', async () => {
  try { const value = await api.chooseFolder(); if (value && value !== root) { setRoot(value); notice(''); if (view === 'history') await loadHistory(); } }
  catch (error) { notice(error.message, 'error'); }
});
$('scan').addEventListener('click', async () => {
  clearPlan();
  const value = await task('扫描日期', () => api.preview({ limit: Number($('limit').value), earliest: $('earliest').value }));
  if (value) renderPlan(value);
});
$('start').addEventListener('click', async () => {
  if (!plan) return;
  const current = plan;
  const result = await task('整理文件', () => api.organize(current.id));
  if (!result || !result.dismissed) plan = undefined;
  outcome(result);
  controls();
});
$('cancel').addEventListener('click', async () => {
  $('cancel').disabled = true; $('cancel').textContent = '正在安全停止…';
  await api.cancel();
});
for (const id of ['limit', 'earliest']) $(id).addEventListener('input', clearPlan);
$('refresh-history').addEventListener('click', loadHistory);
$('open-folder').addEventListener('click', () => api.openFolder(false).catch(error => notice(error.message, 'error')));
$('open-logs').addEventListener('click', () => api.openFolder(true).catch(error => notice(error.message, 'error')));
api.onProgress(progress);
(async () => {
  try {
    const saved = await api.settings(); $('limit').value = saved.limit || 100; $('earliest').value = saved.earliest || '1990-01-01';
    setRoot(await api.root());
  } catch (error) { notice(`启动失败：${error.message}`, 'error'); }
})();
