import path from 'node:path';
import { stat, realpath, open, mkdir, unlink, readdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { scanMedia, photoDate, classify, dateWarning, safePath, exists, moveExclusive, readRecords, cleanup } from '../organize-photos.mjs';

export class Cancelled extends Error { constructor() { super('任务已停止，已完成的移动可在历史记录中撤销'); this.name = 'Cancelled'; } }
function check(context) { if (context.cancelled?.()) throw new Cancelled(); }
const notify = (context, value) => context.progress?.(value);
const key = value => process.platform === 'win32' ? value.toLowerCase() : value;

export function normalizeOptions(options = {}) {
  const limit = Number(options.limit ?? 100), earliest = options.earliest ?? '1990-01-01';
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100000) throw new Error('单日阈值需为 1 到 100000 的整数');
  if (typeof earliest !== 'string' || dateWarning(earliest, new Date(9999, 11, 31), '0000-01-01') === '日期无效') throw new Error('请输入有效的异常日期下限');
  return { limit, earliest };
}

async function snapshot(media) {
  const list = [];
  for (const item of media) {
    const info = await stat(item.filename);
    list.push([item.filename, info.size, info.mtimeMs, info.ino]);
  }
  return createHash('sha256').update(JSON.stringify(list)).digest('hex');
}

export async function preview(root, options = {}, context = {}) {
  root = await realpath(root);
  options = normalizeOptions(options);
  const { media } = await scanMedia(root);
  const fingerprint = await snapshot(media);
  const photos = [], warnings = [];
  for (const [index, item] of media.entries()) {
    check(context);
    const dated = { ...item, ...await photoDate(item.filename, item.type) };
    photos.push(dated);
    const reason = dateWarning(dated.date, new Date(), options.earliest);
    if (reason) warnings.push({ file: path.relative(root, item.filename), date: dated.date, source: dated.source, reason });
    notify(context, { phase: '扫描日期', completed: index + 1, total: media.length, file: item.name });
  }
  check(context);
  const groups = classify(photos, options.limit);
  const reserved = new Set(media.map(item => key(item.filename))), moves = [];
  for (const group of groups) {
    const hasVideo = group.photos.some(item => item.type === 'video');
    for (const item of group.photos) {
      check(context);
      const directory = path.join(root, group.directory, ...(hasVideo ? [item.type === 'video' ? '视频' : '照片'] : []));
      if (key(path.dirname(item.filename)) === key(directory)) continue;
      let destination = path.join(directory, item.name), suffix = 0;
      const ext = path.extname(item.name);
      while (reserved.has(key(destination)) || await exists(destination)) {
        destination = path.join(directory, `${path.basename(item.name, ext)}_${++suffix}${ext}`);
      }
      await safePath(root, destination);
      reserved.add(key(destination));
      moves.push({ source: item.filename, destination, date: item.date, dateSource: item.source });
    }
  }
  return { id: randomUUID(), root, options, fingerprint, moves, warnings,
    totals: { files: photos.length, photos: photos.filter(p => p.type === 'photo').length,
      videos: photos.filter(p => p.type === 'video').length, moves: moves.length, warnings: warnings.length },
    groups: groups.map(group => ({ directory: group.directory,
      photos: group.photos.filter(p => p.type === 'photo').length, videos: group.photos.filter(p => p.type === 'video').length,
      files: group.photos.map(item => ({ name: item.name, source: path.relative(root, item.filename), date: item.date, dateSource: item.source, type: item.type })) })) };
}

async function digest(filename, context) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) { check(context); hash.update(chunk); }
  return hash.digest('hex');
}

async function writeRecord(log, record) { await log.writeFile(`${JSON.stringify(record)}\n`); await log.sync(); }

async function withLock(root, operation) {
  const directory = path.join(root, '照片整理日志');
  await safePath(root, directory);
  await mkdir(directory, { recursive: true });
  const lockPath = path.join(directory, '.organizer.lock');
  await safePath(root, lockPath);
  let lock;
  try { lock = await open(lockPath, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('这个文件夹有其他整理任务，或上次异常退出留下运行锁。请确认没有任务后删除“照片整理日志/.organizer.lock”再重试。');
    throw error;
  }
  try { await lock.writeFile(String(process.pid)); return await operation(); }
  finally { await lock.close(); await unlink(lockPath); }
}

export async function organize(plan, context = {}) {
  const root = await realpath(plan.root);
  if (root !== plan.root) throw new Error('文件夹位置已改变，请重新扫描');
  return withLock(root, async () => {
    check(context);
    const { media } = await scanMedia(root);
    if (await snapshot(media) !== plan.fingerprint) throw new Error('预览后文件已变化，请重新扫描再整理');
    if (!plan.moves.length) return { moved: 0, failed: 0, cancelled: false, errors: [] };
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}_${randomUUID()}.jsonl`;
    const logPath = path.join(root, '照片整理日志', name);
    const log = await open(logPath, 'wx');
    let moved = 0, failed = 0, cancelled = false;
    const errors = [];
    try {
      await writeRecord(log, { kind: 'organize', version: 2, root, options: plan.options, dateWarnings: plan.warnings });
      for (const [index, action] of plan.moves.entries()) {
        check(context);
        await safePath(root, action.source); await safePath(root, action.destination);
        const record = { ...action, status: 'planned', id: randomUUID(), sha256: await digest(action.source, context) };
        check(context);
        await writeRecord(log, record);
        await mkdir(path.dirname(action.destination), { recursive: true });
        try { await moveExclusive(action.source, action.destination); }
        catch (error) {
          failed++;
          errors.push({ file: path.relative(root, action.source), error: error.message });
          await writeRecord(log, { status: 'failed', id: record.id, error: error.message });
          notify(context, { phase: '整理文件', completed: index + 1, total: plan.moves.length, file: path.basename(action.source), moved, failed });
          continue;
        }
        // If saving fails after a move, the synced planned entry is still recoverable.
        await writeRecord(log, { status: 'moved', id: record.id });
        moved++;
        notify(context, { phase: '整理文件', completed: index + 1, total: plan.moves.length, file: path.basename(action.source), moved, failed });
      }
    } catch (error) { if (error instanceof Cancelled) cancelled = true; else throw error; }
    finally { await log.close(); }
    await cleanup(root);
    return { moved, failed, cancelled, errors, log: name };
  });
}

export async function history(root) {
  root = await realpath(root);
  const directory = path.join(root, '照片整理日志');
  await safePath(root, directory);
  if (!await exists(directory)) return [];
  const result = [];
  for (const name of (await readdir(directory)).filter(name => name.endsWith('.jsonl')).sort().reverse()) {
    try {
      const filename = path.join(directory, name);
      await safePath(root, filename);
      const records = await readRecords(filename), header = records[0];
      if (header?.kind !== 'organize' || header.root !== root) { result.push({ name, legacy: true }); continue; }
      const undone = new Set(records.filter(r => r.status === 'undone').map(r => r.id));
      const moved = new Set(records.filter(r => r.status === 'moved').map(r => r.id));
      const actions = [];
      for (const action of records.filter(r => r.status === 'planned' && !undone.has(r.id))) {
        await safePath(root, action.source); await safePath(root, action.destination);
        if (moved.has(action.id) || (!await exists(action.source) && await exists(action.destination))) actions.push(action);
      }
      const complete = records.some(r => r.status === 'undo-complete');
      result.push({ name, date: name.slice(0, 19).replace('T', ' ').replace(/-(\d{2})-(\d{2})$/, ':$1:$2'),
        moved: moved.size, restored: undone.size, remaining: complete ? 0 : actions.length,
        complete, actions: complete ? [] : actions.reverse(), warnings: header.dateWarnings?.length ?? 0 });
    } catch (error) { result.push({ name, error: error.message }); }
  }
  return result;
}

export async function undoLatest(root, expectedName, context = {}) {
  root = await realpath(root);
  return withLock(root, async () => {
    const entries = await history(root);
    // Never silently skip a corrupt newer journal and restore an older batch.
    let batch;
    for (const entry of entries) {
      if (entry.error) throw new Error(`请先检查最新日志：${entry.error}`);
      if (entry.remaining) { batch = entry; break; }
    }
    if (!batch || batch.name !== expectedName) throw new Error('最近一批记录已变化，请刷新历史记录');
    const log = await open(path.join(root, '照片整理日志', batch.name), 'a');
    let restored = 0, failed = 0, cancelled = false;
    const errors = [];
    try {
      for (const [index, action] of batch.actions.entries()) {
        check(context);
        await safePath(root, action.source); await safePath(root, action.destination);
        let alreadyRestored = false;
        try {
          if (await exists(action.source)) {
            if (await exists(action.destination) || !action.sha256 || await digest(action.source, context) !== action.sha256) throw new Error('原位置已有文件，不会覆盖；移走冲突文件后可重试');
            alreadyRestored = true;
          } else {
            if (!action.sha256 || await digest(action.destination, context) !== action.sha256) throw new Error('文件已修改或缺少校验信息，已保留文件');
          }
          check(context);
          if (!alreadyRestored) { await mkdir(path.dirname(action.source), { recursive: true }); await moveExclusive(action.destination, action.source); }
        } catch (error) {
          if (error instanceof Cancelled) throw error;
          failed++; errors.push({ file: path.relative(root, action.source), error: error.message });
          notify(context, { phase: '撤销整理', completed: index + 1, total: batch.actions.length, restored, failed });
          continue;
        }
        await writeRecord(log, { status: 'undone', id: action.id });
        restored++;
        notify(context, { phase: '撤销整理', completed: index + 1, total: batch.actions.length, file: path.basename(action.source), restored, failed });
      }
      if (!failed) await writeRecord(log, { status: 'undo-complete' });
    } catch (error) { if (error instanceof Cancelled) cancelled = true; else throw error; }
    finally { await log.close(); }
    await cleanup(root);
    return { restored, failed, cancelled, errors, log: batch.name };
  });
}
