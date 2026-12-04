import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { captureBrowserRecipe, resolveChromiumExecutable, storyUrl } from '../src/browser.mjs';
import {
  captureBrowserTake,
  resolveChromiumExecutable as takeResolveChromiumExecutable,
  startCdpScreencastCapture,
} from '../src/take-browser.mjs';

test('storyUrl serializes plain object args to Storybook key:value format while keeping string args unchanged', () => {
  const fromObject = storyUrl(
    'http://localhost:6006',
    {
      story: 'components-button--primary',
      args: { size: 'large', label: 'Hello World', count: 3, disabled: false, omitted: undefined },
    },
    'dark'
  );
  assert.equal(
    fromObject,
    'http://localhost:6006/iframe.html?id=components-button--primary&viewMode=story&globals=theme:dark&args=size:large;label:Hello%20World;count:3;disabled:false'
  );

  const fromEmptyObject = storyUrl(
    'http://localhost:6006/',
    { story: 'components-button--primary', args: { omitted: undefined } },
    'light'
  );
  assert.equal(
    fromEmptyObject,
    'http://localhost:6006/iframe.html?id=components-button--primary&viewMode=story&globals=theme:light'
  );

  const fromString = storyUrl(
    'http://localhost:6006',
    { story: 'components-button--primary', args: 'size:small;disabled:true' },
    'dark'
  );
  assert.equal(
    fromString,
    'http://localhost:6006/iframe.html?id=components-button--primary&viewMode=story&globals=theme:dark&args=size:small;disabled:true'
  );
});

test('resolveChromiumExecutable uses injected exists for cache discovery, checks /snap/bin/chromium, and shares one helper', async (t) => {
  assert.equal(resolveChromiumExecutable, takeResolveChromiumExecutable);

  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-chromium-stub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pwCache = join(dir, 'ms-playwright');
  const newerBin = join(pwCache, 'chromium-1200', 'chrome-linux64', 'chrome');
  const olderBin = join(pwCache, 'chromium-1100', 'chrome-linux64', 'chrome');
  await mkdir(join(pwCache, 'chromium-1200', 'chrome-linux64'), { recursive: true });
  await mkdir(join(pwCache, 'chromium-1100', 'chrome-linux64'), { recursive: true });
  await writeFile(newerBin, '');
  await writeFile(olderBin, '');

  // Injected exists rejects newerBin even though it exists on disk, so olderBin must be selected.
  const selected = resolveChromiumExecutable({
    env: { PLAYWRIGHT_BROWSERS_PATH: pwCache },
    platform: 'linux',
    home: dir,
    exists: (p) => p === pwCache || p === olderBin,
  });
  assert.equal(selected, olderBin);

  // Linux defaults to chromium for Playwright capture, and prefers google-chrome when preferChrome is set (Remotion H.264)
  const linuxDefault = resolveChromiumExecutable({
    env: {},
    platform: 'linux',
    home: join(dir, 'empty-home'),
    exists: (p) => p === '/usr/bin/chromium' || p === '/usr/bin/google-chrome',
  });
  assert.equal(linuxDefault, '/usr/bin/chromium');

  const linuxChrome = resolveChromiumExecutable({
    env: { PLAYWRIGHT_BROWSERS_PATH: pwCache },
    platform: 'linux',
    home: dir,
    exists: (p) => p === pwCache || p === newerBin || p === '/usr/bin/chromium' || p === '/usr/bin/google-chrome',
    preferChrome: true,
  });
  assert.equal(linuxChrome, '/usr/bin/google-chrome');

  // Linux snap fallback
  const snap = resolveChromiumExecutable({
    env: {},
    platform: 'linux',
    home: join(dir, 'empty-home'),
    exists: (p) => p === '/snap/bin/chromium',
  });
  assert.equal(snap, '/snap/bin/chromium');

  // Missing error hints bunx playwright-core install chromium (no agent-browser install)
  assert.throws(
    () =>
      resolveChromiumExecutable({
        env: {},
        platform: 'linux',
        home: join(dir, 'empty-home'),
        exists: () => false,
      }),
    (err) => {
      assert.match(err.message, /bunx playwright-core install chromium/);
      assert.doesNotMatch(err.message, /agent-browser install/);
      return true;
    }
  );
});

test('captureBrowserRecipe and captureBrowserTake reject removed driver: "agent-browser" with a clear error', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-agent-browser-reject-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  await assert.rejects(
    captureBrowserRecipe({
      cwd,
      out: join(cwd, 'out'),
      name: 'legacy',
      recipe: { source: 'browser', driver: 'agent-browser', url: 'http://127.0.0.1:9999' },
    }),
    /agent-browser.*playwright-core/i
  );

  await assert.rejects(
    captureBrowserTake({
      out: join(cwd, 'out'),
      name: 'legacy',
      recipe: { source: 'browser', driver: 'agent-browser', url: 'http://127.0.0.1:9999' },
    }),
    /legacy:.*agent-browser.*playwright-core/i
  );

  await assert.rejects(
    captureBrowserTake({
      out: join(cwd, 'out'),
      recipe: { source: 'browser', driver: 'agent-browser', url: 'http://127.0.0.1:9999' },
    }),
    { message: /^driver "agent-browser".*playwright-core/i }
  );
});

test('startCdpScreencastCapture detaches listener on startup failure/abort and captureBrowserRecipe propagates frame write errors', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-screencast-errors-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const framesDir = join(cwd, 'frames');
  await mkdir(framesDir, { recursive: true });

  // 1. Page.startScreencast rejection detaches the Page.screencastFrame listener.
  const listeners = new Map();
  let offCalls = 0;
  const failingCdp = {
    on(event, fn) {
      listeners.set(event, fn);
    },
    off(event, fn) {
      offCalls += 1;
      if (listeners.get(event) === fn) listeners.delete(event);
    },
    async send(method) {
      if (method === 'Page.captureScreenshot') return { data: Buffer.from('init').toString('base64') };
      if (method === 'Page.startScreencast') throw Error('startScreencast boom');
      return {};
    },
  };
  await assert.rejects(
    startCdpScreencastCapture({
      cdp: failingCdp,
      framesDir,
      maxWidth: 320,
      maxHeight: 240,
      writeFrame: async () => {},
    }),
    /startScreencast boom/
  );
  assert.equal(offCalls, 1);
  assert.equal(listeners.size, 0);

  // 2. Abort while Page.startScreencast is in flight detaches listener and stops screencast.
  const ac = new AbortController();
  const abortListeners = new Map();
  let stopCalled = false;
  const abortingCdp = {
    on(event, fn) {
      abortListeners.set(event, fn);
    },
    off(event, fn) {
      if (abortListeners.get(event) === fn) abortListeners.delete(event);
    },
    async send(method) {
      if (method === 'Page.captureScreenshot') return { data: Buffer.from('init').toString('base64') };
      if (method === 'Page.startScreencast') {
        ac.abort('cancelled mid-start');
        return {};
      }
      if (method === 'Page.stopScreencast') {
        stopCalled = true;
        return {};
      }
      return {};
    },
  };
  await assert.rejects(
    startCdpScreencastCapture({
      cdp: abortingCdp,
      framesDir,
      maxWidth: 320,
      maxHeight: 240,
      writeFrame: async () => {},
      signal: ac.signal,
    }),
    (err) => err?.name === 'AbortError'
  );
  assert.equal(abortListeners.size, 0);
  assert.equal(stopCalled, true);

  // 3. captureBrowserRecipe propagates frame disk-write rejections from screencast.stop().
  let frameListener = null;
  const mockCdp = {
    on(event, fn) {
      if (event === 'Page.screencastFrame') frameListener = fn;
    },
    off(event, fn) {
      if (event === 'Page.screencastFrame' && frameListener === fn) frameListener = null;
    },
    async send(method) {
      if (method === 'Page.captureScreenshot') return { data: Buffer.from('init').toString('base64') };
      if (method === 'Page.startScreencast') {
        frameListener?.({
          data: Buffer.from('frame1').toString('base64'),
          metadata: { timestamp: 1 },
          sessionId: 1,
        });
        return {};
      }
      return {};
    },
    async detach() {},
  };
  const mockPage = {
    async goto() {},
    async evaluate() { return true; },
    mouse: { async move() {} },
    async close() {},
  };
  const mockContext = {
    async newPage() { return mockPage; },
    async newCDPSession() { return mockCdp; },
    async close() {},
  };
  const mockPlaywright = {
    chromium: {
      async launch() {
        return {
          async newContext() { return mockContext; },
          async close() {},
        };
      },
    },
  };

  let writeCount = 0;
  await assert.rejects(
    captureBrowserRecipe({
      cwd,
      out: join(cwd, 'out'),
      name: 'write-fail',
      playwright: mockPlaywright,
      writeFrame: async () => {
        writeCount += 1;
        if (writeCount > 1) {
          throw Object.assign(Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
      },
      recipe: {
        source: 'browser',
        url: 'http://127.0.0.1:9999',
        viewport: [320, 240],
        format: 'mp4',
        fps: 10,
        duration: 0.05,
      },
    }),
    /ENOSPC: no space left on device/
  );
});

test('real browser waits for mounted content, applies input, crops and stacks themes', {
  skip: !process.env.SCREEN_KIT_BROWSER_TESTS,
}, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-browser-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const page = join(cwd, 'fixture.html');
  await writeFile(page, `<!doctype html><style>body{margin:0}#tile{width:100px;height:50px;background:red;border:0}</style>
<div id="mount"></div><script>setTimeout(()=>{const tile=document.createElement('button');tile.id='tile';tile.textContent='capture';tile.onclick=()=>tile.style.background='rgb(0, 128, 0)';document.querySelector('#mount').append(tile)},150)</script>`);
  const result = await captureBrowserRecipe({ cwd, out: join(cwd, 'out'), name: 'fixture', scale: 2,
    recipe: { url: pathToFileURL(page).href, viewport: [320, 240], ready: '#tile',
      themes: ['dark', 'light'], prepare: ['document.body.dataset.prepared = String(Number(document.body.dataset.prepared ?? 0) + 1);'],
      steps: ['if (document.body.dataset.prepared !== "1") throw Error("prepare did not run once before steps");', ['click', '#tile']],
      clip: '(() => { if (document.body.dataset.prepared !== "1") throw Error("readiness repeated preparation"); return $.box($.one("#tile")); })()' } });
  assert.deepEqual([result.width, result.height], [200, 200]);
  const meta = await sharp(result.file).metadata();
  assert.ok(meta.icc, 'export carries a colour profile');
  const { data } = await sharp(result.file).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[1] > 100 && data[0] < 10 && data[2] < 10, 'the real click changed the tile to green');
});

test('real browser records timed input to a playable video', {
  skip: !process.env.SCREEN_KIT_BROWSER_TESTS,
}, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-video-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const page = join(cwd, 'fixture.html');
  await writeFile(page, `<!doctype html><style>body{margin:0;background:#123}button{width:160px;height:100px}</style>
<button onclick="document.body.style.background='orange'">change</button>`);
  const result = await captureBrowserRecipe({ cwd, out: join(cwd, 'out'), name: 'video', scale: 1,
    recipe: { url: pathToFileURL(page).href, viewport: [320, 240], format: 'webm', fps: 10, duration: 2,
      steps: [{ at: .5, click: 'button' }] } });
  const { stdout } = await promisify(execFile)('ffprobe', ['-v', 'quiet', '-print_format', 'json',
    '-show_streams', '-show_format', result.file]);
  const probe = JSON.parse(stdout), video = probe.streams.find(stream => stream.codec_type === 'video');
  assert.deepEqual([video.width, video.height], [320, 240]);
  assert.ok(Number(probe.format.duration) >= 1.8, 'the recording includes the planned hold');
  assert.equal(result.events.length, 1);
  assert.ok(result.events[0].at >= .5, 'real input happens at the planned time');
});

test('readiness preserves a deliberately opened story alert', {
  skip: !process.env.SCREEN_KIT_BROWSER_TESTS,
}, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-alert-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const page = join(cwd, 'fixture.html');
  await writeFile(page, `<!doctype html><style>body{margin:0}#message{display:none;width:120px;height:60px;background:green}</style>
<div id="storybook-root"><button id="open" onclick="document.querySelector('#message').style.display='block'">open</button>
<div id="message" class="group/alert"><button onclick="this.parentElement.style.display='none'">close</button>Keep this alert</div></div>`);
  const result = await captureBrowserRecipe({ cwd, out: join(cwd, 'out'), name: 'alert', scale: 1,
    recipe: { url: pathToFileURL(page).href, story: 'fixture-alert', viewport: [320, 240],
      steps: [['click', '#open']], clip: '$.box($.one("#message"))' } });
  assert.deepEqual([result.width, result.height], [120, 60]);
});
