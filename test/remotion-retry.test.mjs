import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { RenderInternals } from '@remotion/renderer';
import { isMissingNavigationResponse, runRemotion } from '../src/internal/remotion-retry.mjs';

// The very message @remotion/renderer's gotoPageOrThrow throws when a page loads without a recorded response
const noResponse = () => Error('Visited "http://localhost:54290/index.html" but got no response.');

/** A pooled browser whose calls open a tab each; a failed attempt leaves its tab open, as Remotion 4.0.545 does. */
function fakeBrowser() {
  const open = new Set([{ name: 'blank' }]);
  return {
    open,
    pages: async () => [...open],
    newPage: () => { const page = { close: async () => { open.delete(page); } }; open.add(page); return page; },
  };
}

function flaky(failures, error = noResponse) {
  const calls = [];
  return { calls, call: async options => {
    calls.push(options);
    const page = options.puppeteerInstance?.newPage();
    if (calls.length <= failures) throw error();
    await page?.close();
    return 'rendered';
  } };
}

test('a render whose page got no response runs again on a fresh port, its failed tabs closed', async () => {
  const browser = fakeBrowser();
  const { calls, call } = flaky(2);
  let port = 3999;
  const retried = [];
  const result = await runRemotion(call, { frame: 3, puppeteerInstance: browser },
    { delayMs: 1, freshPort: async () => ++port, onRetry: (_, attempt) => retried.push(attempt) });
  assert.equal(result, 'rendered');
  assert.deepEqual(calls.map(options => [options.frame, options.port]), [[3, 4000], [3, 4001], [3, 4002]]);
  assert.deepEqual(retried, [1, 2]);
  assert.deepEqual([...browser.open].map(page => page.name), ['blank'], 'only the tab that was open before is left');
});

test('it gives up after its attempts, and any other failure fails at once', async () => {
  const always = flaky(Infinity);
  await assert.rejects(runRemotion(always.call, {}, { attempts: 3, delayMs: 1 }), /got no response/);
  assert.equal(always.calls.length, 3);
  const other = flaky(1, () => Error('Visited "http://localhost:1/index.html" but the status code was 404'));
  await assert.rejects(runRemotion(other.call, {}, { delayMs: 1 }), /404/);
  assert.equal(other.calls.length, 1);
  assert.equal(isMissingNavigationResponse(Error('renderStill() got cancelled')), false);
});

test('an abort during the pause before a retry runs nothing more', async () => {
  const { calls, call } = flaky(1);
  const controller = new AbortController();
  const pending = runRemotion(call, {}, { delayMs: 10_000, signal: controller.signal,
    onRetry: () => setTimeout(() => controller.abort(Error('Timeline render aborted')), 20) });
  const started = Date.now();
  await assert.rejects(pending, /Timeline render aborted/);
  assert.equal(calls.length, 1);
  assert.ok(Date.now() - started < 2000, 'the pause ends with the abort');
});

test('an abort that fails a render is reported as the abort, not as its closed browser', async () => {
  const controller = new AbortController();
  const browser = { pages: async () => { if (controller.signal.aborted) throw Error('Target closed'); return []; } };
  const call = async () => { controller.abort(Error('Timeline render aborted')); throw noResponse(); };
  await assert.rejects(runRemotion(call, { puppeteerInstance: browser }, { delayMs: 1, signal: controller.signal, onRetry: () => assert.fail('retried') }),
    /Timeline render aborted/);
});

test('an abort is reported whatever the call failed with, on the last attempt and while the tabs are listed', async () => {
  for (const [error, attempts] of [[Error('Target closed'), 3], [Error('renderStill() got cancelled'), 3], [noResponse(), 1]]) {
    const controller = new AbortController();
    const call = async () => { controller.abort(Error('Timeline render aborted')); throw error; };
    await assert.rejects(runRemotion(call, {}, { attempts, delayMs: 1, signal: controller.signal }), /Timeline render aborted/, error.message);
  }
  const controller = new AbortController();
  const browser = { pages: async () => { controller.abort(Error('Timeline render aborted')); throw Error('Target closed'); } };
  await assert.rejects(runRemotion(async () => assert.fail('called'), { puppeteerInstance: browser }, { signal: controller.signal }), /Timeline render aborted/);
});

test('an aborted session starts no call, even one Remotion cannot cancel (selectComposition)', async () => {
  const { calls, call } = flaky(0);
  const controller = new AbortController();
  controller.abort(Error('Timeline render aborted'));
  await assert.rejects(runRemotion(call, {}, { signal: controller.signal }), /Timeline render aborted/);
  assert.equal(calls.length, 0);
});

/** A port held open on 127.0.0.1 until `close`. */
async function heldPort() {
  const server = createServer();
  await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  return { port: server.address().port, close: () => new Promise(done => server.close(done)) };
}

/** Remotion's own check of the port it was given, where a taken one fails a render. */
async function remotionPortCheck({ port }) {
  const { unlockPort, ...result } = await RenderInternals.getDesiredPort({ desiredPort: port, from: 3000, to: 3100, hostsToTry: ['127.0.0.1'] });
  unlockPort();
  return result.port;
}

test('a render whose port something else took before Remotion bound it runs again on another port', async t => {
  const [taken, free] = [await heldPort(), await heldPort()];
  t.after(() => taken.close());
  await free.close();
  const ports = [taken.port, free.port];
  const errors = [];
  assert.equal(await runRemotion(remotionPortCheck, {}, { delayMs: 1, freshPort: async () => ports.shift(), onRetry: error => errors.push(error.message) }), free.port);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^You specified port/);
});

test('a port that stays taken fails after the attempts, and a port the caller chose is not retried', async t => {
  const taken = await heldPort();
  t.after(() => taken.close());
  let asked = 0;
  await assert.rejects(runRemotion(remotionPortCheck, {}, { delayMs: 1, freshPort: async () => { asked++; return taken.port; } }), /is not available/);
  assert.equal(asked, 3);
  await assert.rejects(runRemotion(remotionPortCheck, { port: taken.port }, { delayMs: 1, onRetry: () => assert.fail('retried') }), /is not available/);
});
