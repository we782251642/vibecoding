import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readdir, rm, readFile, utimes, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { preview, organize, history, undoLatest } from './core.mjs';

async function fixture(run) {
  const root = await mkdtemp(path.join(tmpdir(), 'shiguang-core-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}
async function media(root, name, day) {
  const filename = path.join(root, name); await writeFile(filename, name);
  const time = new Date(2026, 0, day, 12); await utimes(filename, time, time);
}

test('desktop core previews without writes, supports custom thresholds, and incrementally reorganizes and undoes', () => fixture(async root => {
  await media(root, 'one.jpg', 1); await media(root, 'two.jpg', 2);
  let plan = await preview(root, { limit: 1 });
  assert.equal(plan.moves.length, 2); assert.equal(plan.groups.length, 1);
  assert.equal((await readdir(root)).length, 2);
  assert.equal((await organize(plan)).moved, 2);
  await media(root, 'three.jpg', 1); await media(root, 'clip.mp4', 1);
  plan = await preview(root, { limit: 1 });
  assert.equal(plan.groups.length, 2);
  assert.equal((await organize(plan)).moved, 4);
  const entries = await history(root);
  assert.equal(entries[0].remaining, 4);
  await undoLatest(root, entries[0].name);
  assert.equal(await readFile(path.join(root, 'three.jpg'), 'utf8'), 'three.jpg');
  const prior = (await history(root)).find(item => item.remaining);
  await undoLatest(root, prior.name);
  assert.equal((await readdir(root)).filter(name => name.endsWith('.jpg')).length, 3);
}));

test('changed previews and concurrent folder operations cannot move files', () => fixture(async root => {
  await media(root, 'one.jpg', 1);
  const plan = await preview(root);
  await writeFile(path.join(root, 'new.jpg'), 'new');
  await assert.rejects(organize(plan), /重新扫描/);
  assert.equal(await readFile(path.join(root, 'one.jpg'), 'utf8'), 'one.jpg');
  const next = await preview(root);
  await mkdir(path.join(root, '照片整理日志'), { recursive: true });
  await writeFile(path.join(root, '照片整理日志', '.organizer.lock'), 'another process');
  await assert.rejects(organize(next), /其他整理任务/);
}));

test('cancellation stops at a file boundary, preserves a usable journal, and undo protects edited files', () => fixture(async root => {
  await media(root, 'one.jpg', 1); await media(root, 'two.jpg', 2);
  const plan = await preview(root);
  let stop = false;
  const result = await organize(plan, { cancelled: () => stop, progress: () => { stop = true; } });
  assert.equal(result.cancelled, true); assert.equal(result.moved, 1);
  const batch = (await history(root)).find(item => item.remaining);
  const moved = batch.actions[0];
  await writeFile(moved.destination, 'edited');
  const protectedResult = await undoLatest(root, batch.name);
  assert.equal(protectedResult.failed, 1);
  assert.equal(await readFile(moved.destination, 'utf8'), 'edited');
  await writeFile(moved.destination, path.basename(moved.source));
  assert.equal((await undoLatest(root, batch.name)).restored, 1);
}));
