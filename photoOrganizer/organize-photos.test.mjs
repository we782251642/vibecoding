import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, exifDate, moveExclusive, dateWarning } from './organize-photos.mjs';
import { mkdtemp, writeFile, readFile, copyFile, mkdir, readdir, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('date warnings use calendar boundaries and do not flag today or the lower limit', () => {
  const now = new Date(2026, 11, 31, 23, 59);
  assert.equal(dateWarning('2026-12-31', now), null);
  assert.equal(dateWarning('1990-01-01', now), null);
  assert.match(dateWarning('1989-12-31', now), /早于/);
  assert.match(dateWarning('2027-01-01', now), /晚于今天/);
  assert.match(dateWarning('2026-02-29', now), /无效/);
});

test('abnormal dates are listed before moving, retained in logs, and preview does not write', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'photo-date-warning-test-'));
  try {
    const script = path.join(root, 'organize-photos.mjs');
    await copyFile(new URL('./organize-photos.mjs', import.meta.url), script);
    await writeFile(path.join(root, 'future.jpg'), jpeg('2999:01:01 12:00:00'));
    await writeFile(path.join(root, 'old.jpg'), jpeg('1980:01:01 12:00:00'));
    const run = (...flags) => spawnSync(process.execPath, [script, ...flags], { encoding: 'utf8' });
    const preview = run('--dry-run');
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stderr, /发现 2 个文件/);
    assert.match(preview.stderr, /future.jpg/);
    assert.match(preview.stderr, /来源：EXIF/);
    assert.match(preview.stderr, /old.jpg/);
    assert.equal((await readdir(root)).length, 3);
    const applied = run('--apply');
    assert.equal(applied.status, 0, applied.stderr);
    const logs = path.join(root, '照片整理日志');
    const first = (await readFile(path.join(logs, (await readdir(logs))[0]), 'utf8')).split('\n')[0];
    assert.equal(JSON.parse(first).dateWarnings.length, 2);
    assert.deepEqual(await readFile(path.join(root, '2999', '01', '2999-01-01', 'future.jpg')), jpeg('2999:01:01 12:00:00'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('incremental 80 + 30 photos regroup across the threshold; videos classify separately; undo restores both batches', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'photo-incremental-test-'));
  try {
    const script = path.join(root, 'organize-photos.mjs');
    await copyFile(new URL('./organize-photos.mjs', import.meta.url), script);
    const run = (...args) => {
      const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return result.stdout;
    };
    for (let i = 0; i < 80; i++) await writeFile(path.join(root, `${i}.jpg`), jpeg('2026:01:01 12:00:00'));
    await writeFile(path.join(root, 'next.jpg'), jpeg('2026:01:02 12:00:00'));
    await writeFile(path.join(root, 'clip.MP4'), 'video fixture');
    const time = new Date(2026, 0, 1, 12);
    await utimes(path.join(root, 'clip.MP4'), time, time);
    run('--apply');
    const range = path.join(root, '2026', '01', '2026-01-01_至_2026-01-02');
    assert.equal((await readdir(path.join(range, '照片'))).length, 81);
    assert.equal(await readFile(path.join(range, '视频', 'clip.MP4'), 'utf8'), 'video fixture');
    for (let i = 80; i < 110; i++) await writeFile(path.join(root, `${i}.jpg`), jpeg('2026:01:01 12:00:00'));
    assert.match(run('--dry-run'), /本次需移动 112 个/);
    run('--apply');
    const single = path.join(root, '2026', '01', '2026-01-01');
    assert.equal((await readdir(path.join(single, '照片'))).length, 110);
    assert.equal((await readdir(path.join(root, '2026', '01', '2026-01-02'))).length, 1);
    assert.equal(await readFile(path.join(single, '视频', 'clip.MP4'), 'utf8'), 'video fixture');
    assert.match(run('--apply'), /本次需移动 0 个/);
    assert.match(run('--undo', '--dry-run'), /恢复 112 个/);
    run('--undo', '--apply');
    assert.equal((await readdir(path.join(range, '照片'))).length, 81);
    assert.equal(await readFile(path.join(root, '100.jpg')).then(b => b.length), jpeg('2026:01:01 12:00:00').length);
    run('--undo', '--apply');
    assert.equal((await readdir(root)).filter(name => name.endsWith('.jpg')).length, 111);
    assert.equal(await readFile(path.join(root, 'clip.MP4'), 'utf8'), 'video fixture');
    assert.match(run('--undo', '--apply'), /没有可撤销/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('undo protects edited files and occupied original paths and can resume after conflicts are resolved', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'photo-undo-test-'));
  try {
    const script = path.join(root, 'organize-photos.mjs');
    await copyFile(new URL('./organize-photos.mjs', import.meta.url), script);
    const photo = jpeg('2026:03:04 12:00:00');
    const original = path.join(root, 'test.jpg');
    await writeFile(original, photo);
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(run('--apply').status, 0);
    const target = path.join(root, '2026', '03', '2026-03-04', 'test.jpg');
    await writeFile(target, 'edited');
    assert.equal(run('--undo', '--apply').status, 1);
    assert.equal(await readFile(target, 'utf8'), 'edited');
    await writeFile(target, photo);
    await writeFile(original, 'new original');
    assert.equal(run('--undo', '--apply').status, 1);
    assert.equal(await readFile(original, 'utf8'), 'new original');
    await rm(original);
    assert.equal(run('--undo', '--apply').status, 0);
    assert.deepEqual(await readFile(original), photo);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('100 stays in ranges; 101 splits ranges; months and years remain separate', () => {
  const day = (date, count) => Array.from({ length: count }, (_, i) => ({ date, name: `${date}_${i}.jpg` }));
  const groups = classify([
    ...day('2026-12-01', 100), ...day('2026-12-03', 2), ...day('2026-12-04', 101),
    ...day('2026-12-05', 1), ...day('2026-12-07', 3), ...day('2027-01-01', 2),
    ...day('2026-11-30', 1),
  ]);
  assert.deepEqual(groups.map(g => [g.directory.split(path.sep).join('/'), g.photos.length]), [
    ['2026/11/2026-11-30', 1], ['2026/12/2026-12-01_至_2026-12-03', 102],
    ['2026/12/2026-12-04', 101], ['2026/12/2026-12-05_至_2026-12-07', 4],
    ['2027/01/2027-01-01', 2],
  ]);
});

function jpeg(date) {
  const tiff = Buffer.alloc(64);
  tiff.write('II'); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x8769, 10); tiff.writeUInt16LE(4, 12);
  tiff.writeUInt32LE(1, 14); tiff.writeUInt32LE(26, 18);
  tiff.writeUInt16LE(1, 26);
  tiff.writeUInt16LE(0x9003, 28); tiff.writeUInt16LE(2, 30);
  tiff.writeUInt32LE(20, 32); tiff.writeUInt32LE(44, 36);
  tiff.write(date, 44);
  const marker = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0]);
  marker.writeUInt16BE(tiff.length + 8, 4);
  return Buffer.concat([marker, Buffer.from('Exif\0\0'), tiff, Buffer.from([0xff, 0xd9])]);
}

test('photo-only groups flatten old folders; adding video splits them; undo restores the layout', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'photo-layout-test-'));
  try {
    const script = path.join(root, 'organize-photos.mjs');
    await copyFile(new URL('./organize-photos.mjs', import.meta.url), script);
    const group = path.join(root, '2026', '05', '2026-05-01');
    const legacy = path.join(group, '照片');
    await mkdir(legacy, { recursive: true });
    const photo = jpeg('2026:05:01 12:00:00');
    await writeFile(path.join(legacy, 'a.jpg'), photo);
    const run = (...args) => {
      const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return result.stdout;
    };
    run('--apply');
    assert.deepEqual(await readdir(group), ['a.jpg']);
    run('--undo', '--apply');
    assert.deepEqual(await readFile(path.join(legacy, 'a.jpg')), photo);
    run('--apply');
    const video = path.join(root, 'b.mp4');
    await writeFile(video, 'video');
    const time = new Date(2026, 4, 1, 12);
    await utimes(video, time, time);
    run('--apply');
    assert.deepEqual((await readdir(group)).sort(), ['照片', '视频'].sort());
    assert.deepEqual(await readFile(path.join(legacy, 'a.jpg')), photo);
    assert.equal(await readFile(path.join(group, '视频', 'b.mp4'), 'utf8'), 'video');
    run('--undo', '--apply');
    assert.deepEqual(await readdir(group), ['a.jpg']);
    assert.equal(await readFile(video, 'utf8'), 'video');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('reads original EXIF date and rejects invalid dates or malformed offsets', () => {
  assert.equal(exifDate(jpeg('2024:02:29 12:34:56')), '2024-02-29');
  assert.equal(exifDate(jpeg('2026:02:29 12:34:56')), null);
  assert.equal(exifDate(Buffer.from('not a photo')), null);
  assert.equal(exifDate(jpeg('2024:02:29 12:34:56').subarray(0, 30)), null);
});

test('standalone CLI previews without writes, sorts by EXIF/fallback, preserves collisions, and ignores subfolders', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'photo-organizer-test-'));
  try {
    const script = path.join(root, 'organize-photos.mjs');
    await copyFile(new URL('./organize-photos.mjs', import.meta.url), script);
    const photo = jpeg('2024:02:29 12:34:56');
    await writeFile(path.join(root, 'photo.jpg'), photo);
    await writeFile(path.join(root, 'fallback.png'), 'fixture without EXIF');
    const modified = new Date(2025, 5, 1, 12);
    await utimes(path.join(root, 'fallback.png'), modified, modified);
    await mkdir(path.join(root, 'nested'));
    await writeFile(path.join(root, 'nested', 'ignored.jpg'), photo);
    const destination = path.join(root, '2024', '02', '2024-02-29');
    await mkdir(destination, { recursive: true });
    await writeFile(path.join(destination, 'photo.jpg'), photo);
    const run = flags => spawnSync(process.execPath, [script, ...flags], { cwd: tmpdir(), encoding: 'utf8' });
    const preview = run(['--dry-run']);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /EXIF 2 张，使用修改时间 1 个/);
    assert.ok((await readdir(root)).includes('photo.jpg'));
    assert.ok(!(await readdir(root)).includes('照片整理日志'));
    const applied = run(['--apply']);
    assert.equal(applied.status, 0, applied.stderr);
    assert.deepEqual(await readFile(path.join(destination, 'photo.jpg')), photo);
    assert.deepEqual(await readFile(path.join(destination, 'photo_1.jpg')), photo);
    assert.equal(await readFile(path.join(root, '2025', '06', '2025-06-01', 'fallback.png'), 'utf8'), 'fixture without EXIF');
    assert.ok(!(await readdir(root)).includes('photo.jpg'));
    assert.deepEqual(await readFile(path.join(root, 'nested', 'ignored.jpg')), photo);
    assert.match(run(['--apply']).stdout, /本次需移动 0 个/);
    const log = (await readdir(path.join(root, '照片整理日志')))[0];
    const records = (await readFile(path.join(root, '照片整理日志', log), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(records.filter(record => record.status === 'moved').length, 2);
    await writeFile(path.join(root, 'source.jpg'), 'source');
    await assert.rejects(moveExclusive(path.join(root, 'source.jpg'), path.join(destination, 'photo.jpg')), { code: 'EEXIST' });
    assert.equal(await readFile(path.join(root, 'source.jpg'), 'utf8'), 'source');
  } finally { await rm(root, { recursive: true, force: true }); }
});
