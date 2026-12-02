import { parentPort } from 'node:worker_threads';
import { preview, organize, history, undoLatest } from './core.mjs';

let plan;
parentPort.on('message', async ({ id, action, root, options, planId, name, cancelBuffer }) => {
  const cancel = new Int32Array(cancelBuffer);
  let last = 0;
  const context = { cancelled: () => Atomics.load(cancel, 0) === 1, progress: value => {
    if (Date.now() - last < 80 && value.completed !== value.total) return;
    last = Date.now(); parentPort.postMessage({ id, progress: value });
  } };
  try {
    let result;
    if (action === 'preview') { plan = undefined; plan = await preview(root, options, context); result = plan; }
    else if (action === 'organize') {
      if (!plan || plan.id !== planId || plan.root !== root) throw new Error('请先重新扫描文件夹');
      const current = plan; plan = undefined;
      result = await organize(current, context);
    } else if (action === 'history') result = (await history(root)).map(({ actions, ...batch }) => ({ ...batch,
      examples: actions?.slice(0, 8).map(item => ({ source: item.source, destination: item.destination })) }));
    else if (action === 'undo') { plan = undefined; result = await undoLatest(root, name, context); }
    else throw new Error('未知操作');
    parentPort.postMessage({ id, result });
  } catch (error) { parentPort.postMessage({ id, error: error.message, cancelled: error.name === 'Cancelled' }); }
});
