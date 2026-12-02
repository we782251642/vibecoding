/**
 * Node.js 20+，无需依赖。将本文件放进照片目录后运行：node organize-photos.mjs
 * 扫描同级媒体及 年/月/日期分组 内的已分类媒体，自动增量重分组，不扫描其他目录。
 * 默认预览并询问确认；--dry-run 仅预览；--apply 直接执行；--undo 撤销最近一批。
 * 照片时间：EXIF 拍摄时间 → EXIF 数字化/图片时间 → 修改时间；视频按修改时间。
 * 分组内没有视频时直接存放照片；有视频时使用 照片、视频 子目录。
 * 阈值只计算照片数量。
 * 年/月内，单日超过 100 张独立分类，其余连续日期合并；恰好 100 张不独立。
 * 不覆盖同名文件；移动记录保存在 照片整理日志，可据此找回原始文件名。
 * 未来日期或早于1990年的日期会提示文件和日期来源；仅提示，仍按原日期分类。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, readdir, stat, lstat, readFile, mkdir, link, copyFile, unlink, utimes, rmdir } from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { createInterface } from 'node:readline/promises';

const EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff', '.heic', '.heif', '.avif', '.bmp', '.gif']);
const VIDEOS = new Set(['.mp4', '.mov', '.m4v', '.avi', '.mkv', '.webm', '.mts', '.m2ts', '.3gp', '.wmv']);
const LIMIT = 100;
// 仅提示，不自动改日期；有更早的历史照片时可调整此下限。
const EARLIEST_DATE = '1990-01-01';

export function dateWarning(date, now = new Date(), earliest = EARLIEST_DATE) {
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match || !validDate(`${match[1]}:${match[2]}:${match[3]} 00:00:00`)) return '日期无效';
  if (date > today) return `晚于今天（${today}），可能是设备时间设置错误`;
  if (date < earliest) return `早于 ${earliest}，请确认是否为历史照片或时间信息错误`;
  return null;
}

function validDate(value) {
  const match = /^(\d{4}):([0-9]{2}):([0-9]{2})[ T]\d{2}:\d{2}:\d{2}/.exec(value);
  if (!match) return null;
  const [, year, month, day] = match;
  const check = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return check.getUTCFullYear() === Number(year) && check.getUTCMonth() + 1 === Number(month)
    && check.getUTCDate() === Number(day) ? `${year}-${month}-${day}` : null;
}

// Read TIFF/EXIF directory offsets relative to the TIFF header, with bounds checks.
export function tiffDate(buffer) {
  if (buffer.length < 8) return null;
  const order = buffer.toString('ascii', 0, 2);
  if (!['II', 'MM'].includes(order)) return null;
  const u16 = offset => order === 'II' ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset);
  const u32 = offset => order === 'II' ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
  if (u16(2) !== 42) return null;
  const dates = new Map();
  const visited = new Set();
  function readDirectory(offset) {
    if (visited.has(offset) || visited.size >= 8 || offset < 8 || offset + 2 > buffer.length) return;
    visited.add(offset);
    const count = u16(offset);
    for (let index = 0; index < count; index++) {
      const entry = offset + 2 + index * 12;
      if (entry + 12 > buffer.length) break;
      const tag = u16(entry), type = u16(entry + 2), length = u32(entry + 4);
      if (tag === 0x8769 && type === 4 && length === 1) readDirectory(u32(entry + 8));
      if (![0x9003, 0x9004, 0x0132].includes(tag) || type !== 2 || length < 19 || length > 128) continue;
      const start = u32(entry + 8);
      if (start + length > buffer.length) continue;
      const date = validDate(buffer.toString('ascii', start, start + length));
      if (date) dates.set(tag, date);
    }
  }
  readDirectory(u32(4));
  return dates.get(0x9003) ?? dates.get(0x9004) ?? dates.get(0x0132) ?? null;
}

export function exifDate(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= buffer.length && buffer[offset] === 0xff) {
      const marker = buffer[offset + 1];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0xff) { offset++; continue; }
      if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2 || offset + length + 2 > buffer.length) break;
      if (marker === 0xe1 && buffer.toString('ascii', offset + 4, offset + 10) === 'Exif\0\0') {
        const date = tiffDate(buffer.subarray(offset + 10, offset + length + 2));
        if (date) return date;
      }
      offset += length + 2;
    }
  } else if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    for (let offset = 8; offset + 12 <= buffer.length;) {
      const length = buffer.readUInt32BE(offset);
      if (offset + length + 12 > buffer.length) break;
      if (buffer.toString('ascii', offset + 4, offset + 8) === 'eXIf') return tiffDate(buffer.subarray(offset + 8, offset + 8 + length));
      offset += length + 12;
    }
  } else if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    for (let offset = 12; offset + 8 <= buffer.length;) {
      const length = buffer.readUInt32LE(offset + 4);
      if (offset + 8 + length > buffer.length) break;
      if (buffer.toString('ascii', offset, offset + 4) === 'EXIF') {
        let data = buffer.subarray(offset + 8, offset + 8 + length);
        if (data.toString('ascii', 0, 6) === 'Exif\0\0') data = data.subarray(6);
        return tiffDate(data);
      }
      offset += 8 + length + (length % 2);
    }
  } else return tiffDate(buffer);
  return null;
}

export async function photoDate(filename, type) {
  const info = await stat(filename);
  if (type === 'video') return modifiedDate(info.mtime);
  const handle = await open(filename, 'r');
  try {
    // Bound memory and disk I/O; files without readable EXIF use modification time.
    const header = Buffer.alloc(Math.min(info.size, 4 * 1024 * 1024));
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const date = exifDate(header.subarray(0, bytesRead));
    if (date) return { date, source: 'EXIF' };
    return modifiedDate(info.mtime);
  } finally { await handle.close(); }
}

function modifiedDate(time) {
  return { date: `${time.getFullYear()}-${String(time.getMonth() + 1).padStart(2, '0')}-${String(time.getDate()).padStart(2, '0')}`, source: '修改时间' };
}

export function classify(photos, limit = LIMIT) {
  const months = new Map();
  for (const photo of photos) {
    const month = photo.date.slice(0, 7);
    if (!months.has(month)) months.set(month, new Map());
    const days = months.get(month);
    if (!days.has(photo.date)) days.set(photo.date, []);
    days.get(photo.date).push(photo);
  }
  const groups = [];
  for (const [month, days] of [...months].sort(([a], [b]) => a.localeCompare(b))) {
    let pending = [];
    function emit(items) {
      if (!items.length) return;
      const first = items[0].date, last = items.at(-1).date;
      groups.push({ directory: path.join(month.slice(0, 4), month.slice(5), first === last ? first : `${first}_至_${last}`), photos: items });
    }
    for (const [, items] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
      if (items.filter(item => item.type !== 'video').length > limit) { emit(pending); pending = []; emit(items); }
      else pending.push(...items);
    }
    emit(pending);
  }
  return groups;
}

export async function moveExclusive(source, destination) {
  // Link/copy exclusively instead of rename, which can replace an existing file.
  let created = false;
  try {
    try { await link(source, destination); }
    catch (error) {
      if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
      const info = await stat(source);
      await copyFile(source, destination, constants.COPYFILE_EXCL);
      try { await utimes(destination, info.atime, info.mtime); }
      catch (timeError) { await unlink(destination).catch(() => {}); throw timeError; }
    }
    created = true;
    await unlink(source);
  } catch (error) {
    if (created) await unlink(destination).catch(() => {});
    throw error;
  }
}

// Only follow the layout managed by this tool, never arbitrary folders or symlinks.
export async function scanMedia(root) {
  const media = [], directories = [];
  async function walk(directory, level) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const filename = path.join(directory, entry.name);
      if (entry.isFile()) {
        const extension = path.extname(entry.name).toLowerCase();
        const type = EXTENSIONS.has(extension) ? 'photo' : VIDEOS.has(extension) ? 'video' : null;
        if (type) media.push({ name: entry.name, filename, type });
      } else if (entry.isDirectory()) {
        const allowed = level === 0 ? /^\d{4}$/.test(entry.name)
          : level === 1 ? /^(0[1-9]|1[0-2])$/.test(entry.name)
          : level === 2 ? /^\d{4}-\d{2}-\d{2}(?:_至_\d{4}-\d{2}-\d{2})?$/.test(entry.name)
          : level === 3 && ['照片', '视频'].includes(entry.name);
        if (allowed) { await walk(filename, level + 1); directories.push(filename); }
      }
    }
  }
  await walk(root, 0);
  return { media, directories };
}

export async function hashFile(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

export async function exists(filename) {
  try { await lstat(filename); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// All paths, including journal paths during undo, must stay within this directory.
export async function safePath(root, filename) {
  const relative = path.relative(root, path.resolve(filename));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`路径不在整理目录内：${filename}`);
  }
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error(`不处理链接：${current}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

async function confirm(flags, message) {
  if (flags.includes('--apply')) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return ['y', 'yes'].includes((await rl.question(`${message} 输入 y 确认，其他输入取消：`)).trim().toLowerCase()); }
  finally { rl.close(); }
}

export async function cleanup(root) {
  const { directories } = await scanMedia(root);
  for (const directory of directories) {
    try { await rmdir(directory); }
    catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) console.warn(`保留文件夹：${directory}`); }
  }
}

export async function readRecords(filename) {
  const lines = (await readFile(filename, 'utf8')).trimEnd().split('\n');
  const records = [];
  for (const [index, line] of lines.entries()) {
    try { records.push(JSON.parse(line)); }
    catch { throw new Error(`日志第 ${index + 1} 行不完整，未执行撤销：${filename}`); }
  }
  return records;
}

async function undo(root, flags) {
  const directory = path.join(root, '照片整理日志');
  let names;
  try { names = (await readdir(directory)).filter(name => name.endsWith('.jsonl')).sort().reverse(); }
  catch (error) { if (error.code === 'ENOENT') { console.log('没有可撤销的整理记录。'); return; } throw error; }
  let selected;
  for (const name of names) {
    const filename = path.join(directory, name);
    await safePath(root, filename);
    const records = await readRecords(filename);
    if (records[0]?.kind !== 'organize' || records[0].root !== root || records.some(r => r.status === 'undo-complete')) continue;
    const undone = new Set(records.filter(r => r.status === 'undone').map(r => r.id));
    const plans = new Map(records.filter(r => r.status === 'planned').map(r => [r.id, r]));
    const moved = new Set(records.filter(r => r.status === 'moved').map(r => r.id));
    const actions = [];
    for (const plan of plans.values()) {
      if (undone.has(plan.id)) continue;
      await safePath(root, plan.source); await safePath(root, plan.destination);
      // A synced planned entry can recover a crash immediately after the move.
      if (moved.has(plan.id) || (!await exists(plan.source) && await exists(plan.destination))) actions.push(plan);
    }
    if (actions.length) { selected = { filename, actions: actions.reverse() }; break; }
  }
  if (!selected) { console.log('没有可撤销的整理记录（旧版日志不支持自动撤销）。'); return; }
  console.log(`撤销最近一批：${path.basename(selected.filename)}，恢复 ${selected.actions.length} 个文件。`);
  if (flags.includes('--dry-run') || !await confirm(flags, '将恢复文件到本批整理前的位置。')) return;
  const log = await open(selected.filename, 'a');
  let failed = 0, restored = 0;
  try {
    for (const action of selected.actions) {
      try {
        if (await exists(action.source)) {
          if (await exists(action.destination) || !action.sha256 || await hashFile(action.source) !== action.sha256) {
            throw new Error('原位置已有文件，不覆盖；可移走冲突文件后再次撤销');
          }
          // The previous undo may have stopped after moving but before logging.
          await log.writeFile(`${JSON.stringify({ status: 'undone', id: action.id })}\n`);
          await log.sync();
          restored++;
          continue;
        }
        if (!action.sha256 || await hashFile(action.destination) !== action.sha256) throw new Error('文件内容已改变或缺少校验信息，保留现有文件');
        await mkdir(path.dirname(action.source), { recursive: true });
        await moveExclusive(action.destination, action.source);
        await log.writeFile(`${JSON.stringify({ status: 'undone', id: action.id })}\n`);
        await log.sync();
        restored++;
      } catch (error) { failed++; console.error(`未撤销 ${action.source}：${error.message}`); }
    }
    if (!failed) { await log.writeFile(`${JSON.stringify({ status: 'undo-complete' })}\n`); await log.sync(); }
  } finally { await log.close(); }
  await cleanup(root);
  console.log(`撤销完成：恢复 ${restored} 个，未恢复 ${failed} 个。`);
  if (failed) process.exitCode = 1;
}

async function main() {
  const flags = process.argv.slice(2);
  if (flags.includes('--help')) {
    console.log(`日期提示：晚于今天或早于 ${EARLIEST_DATE} 时列出异常文件；仅提示，不自动改日期或跳过文件。`);
    console.log('将脚本放进媒体目录后运行 node organize-photos.mjs。\n\n--dry-run 预览；\n--apply 直接执行；\n--undo 撤销最近一批（可组合 --apply 或 --dry-run）。\n\n增量扫描同级媒体及年/月/日期分类目录，其他子目录不扫描。\n\n照片优先 EXIF，视频按修改时间。分组无视频时直接存放照片，有视频时分为照片、视频子目录；超过100张照片的日期独立。\n');
    return;
  }
  if (flags.some(flag => !['--dry-run', '--apply', '--undo'].includes(flag))) throw new Error('未知参数，使用 --help 查看用法');
  const root = path.dirname(fileURLToPath(import.meta.url));
  if (flags.includes('--undo')) return undo(root, flags);
  const { media } = await scanMedia(root);
  const photos = [];
  let scanFailures = 0;
  for (const item of media) {
    try { photos.push({ ...item, ...await photoDate(item.filename, item.type) }); }
    catch (error) { scanFailures++; console.error(`无法读取，保留原文件：${item.filename}（${error.message}）`); }
  }
  // Incomplete counts could wrongly regroup existing files. Abort before any move.
  if (scanFailures) throw new Error(`${scanFailures} 个文件无法读取，本次未移动任何文件`);
  const now = new Date();
  const dateWarnings = photos.flatMap(item => {
    const reason = dateWarning(item.date, now);
    return reason ? [{ file: path.relative(root, item.filename), date: item.date, dateSource: item.source, reason }] : [];
  });
  if (dateWarnings.length) {
    console.warn(`\n发现 ${dateWarnings.length} 个文件的日期可能异常：`);
    for (const warning of dateWarnings) {
      console.warn(`  ${warning.file}\n    日期：${warning.date}；来源：${warning.dateSource}；提示：${warning.reason}`);
    }
    console.warn('以上仅为提示，仍按显示日期分类；如日期不正确，请取消并修正时间后重试。\n');
  }
  const groups = classify(photos);
  const reserved = new Set(media.map(item => path.resolve(item.filename).toLowerCase()));
  const moves = [];
  for (const group of groups) {
    const hasVideo = group.photos.some(item => item.type === 'video');
    console.log(`${group.directory}：照片 ${group.photos.filter(p => p.type === 'photo').length}，视频 ${group.photos.filter(p => p.type === 'video').length}`);
    for (const item of group.photos) {
      const directory = hasVideo
        ? path.join(root, group.directory, item.type === 'video' ? '视频' : '照片')
        : path.join(root, group.directory);
      if (path.dirname(item.filename) === directory) continue;
      let destination = path.join(directory, item.name), suffix = 0;
      const ext = path.extname(item.name);
      while (reserved.has(destination.toLowerCase()) || await exists(destination)) {
        destination = path.join(directory, `${path.basename(item.name, ext)}_${++suffix}${ext}`);
      }
      reserved.add(destination.toLowerCase());
      moves.push({ source: item.filename, destination, date: item.date, dateSource: item.source });
    }
  }
  console.log(`共 ${photos.length} 个文件；EXIF ${photos.filter(p => p.source === 'EXIF').length} 张，使用修改时间 ${photos.filter(p => p.source !== 'EXIF').length} 个；本次需移动 ${moves.length} 个，其余保持原位置。`);
  if (!moves.length || flags.includes('--dry-run') || !await confirm(flags, '将按预览移动、重新分组文件。')) return;
  const logDirectory = path.join(root, '照片整理日志');
  await mkdir(logDirectory, { recursive: true });
  const logPath = path.join(logDirectory, `${new Date().toISOString().replace(/[:.]/g, '-')}_${randomUUID()}.jsonl`);
  const log = await open(logPath, 'wx');
  let moved = 0, failed = 0;
  try {
    await log.writeFile(`${JSON.stringify({ kind: 'organize', version: 2, root, dateWarnings })}\n`);
    for (const action of moves) {
      await safePath(root, action.source); await safePath(root, action.destination);
      const record = { ...action, id: randomUUID(), sha256: await hashFile(action.source), status: 'planned' };
      await log.writeFile(`${JSON.stringify(record)}\n`); await log.sync();
      await mkdir(path.dirname(action.destination), { recursive: true });
      try {
        await moveExclusive(action.source, action.destination);
        await log.writeFile(`${JSON.stringify({ status: 'moved', id: record.id })}\n`); await log.sync();
        moved++;
      } catch (error) {
        failed++;
        await log.writeFile(`${JSON.stringify({ status: 'failed', id: record.id, error: error.message })}\n`); await log.sync();
        console.error(`移动失败：${action.source}（${error.message}）`);
      }
    }
  } finally { await log.close(); }
  await cleanup(root);
  console.log(`完成：移动 ${moved} 个，失败 ${failed} 个。日志：${logPath}`);
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`整理失败：${error.message}`); process.exitCode = 1; });
}
