import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';
import sharp from 'sharp';
import { captureBrowserRecipe, shotNames } from '../src/browser.mjs';
import { prepareExtension, zipFromCrx } from '../src/internal/extension.mjs';
import { captureRun } from '../src/run.mjs';

const STORE_ID = 'abcdefghijklmnopabcdefghijklmnop';

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-flow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** An extension that marks the page on a double click and has a page of its own. */
async function fixtureExtension(dir) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Fixture', version: '1.2.3',
    background: { service_worker: 'worker.js' },
    action: {}, permissions: ['scripting'], host_permissions: ['http://*/*'],
    content_scripts: [{ matches: ['http://*/*'], js: ['content.js'] }],
  }));
  await writeFile(join(dir, 'worker.js'), `chrome.action.onClicked.addListener((tab) => chrome.scripting.executeScript({
  target: { tabId: tab.id }, func: () => { document.body.style.background = 'rgb(255, 0, 255)'; },
}));`);
  await writeFile(join(dir, 'content.js'), `document.addEventListener('dblclick', () => {
  const word = getSelection().toString().trim();
  document.body.style.background = word === 'beverage' ? 'rgb(0, 128, 0)' : 'rgb(255, 0, 0)';
});`);
  await writeFile(join(dir, 'page.html'), '<!doctype html><style>body{margin:0;background:rgb(0,0,255)}</style>');
  return dir;
}

function crx(dir, root) {
  const zip = join(root, 'fixture.zip');
  execFileSync('zip', ['-q', '-r', zip, '.'], { cwd: dir });
  return readFile(zip).then((bytes) => {
    const header = Buffer.from('signed header');
    const head = Buffer.alloc(12);
    head.write('Cr24', 0, 'latin1');
    head.writeUInt32LE(3, 4);
    head.writeUInt32LE(header.length, 8);
    return Buffer.concat([head, header, bytes]);
  });
}

const centreColour = async (file) => {
  const { data, info } = await sharp(file).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * 3;
  return [...data.subarray(at, at + 3)];
};

test('a Web Store id is unpacked from its signed package, and an unpacked folder is used as it is', async (t) => {
  const root = await scratch(t);
  const source = await fixtureExtension(join(root, 'source'));
  await mkdir(join(source, '_metadata'));
  await writeFile(join(source, '_metadata', 'verified_contents.json'), '[]');
  const bytes = await crx(source, root);
  const asked = [];
  const fetched = await prepareExtension(STORE_ID, {
    fetch: async (url) => { asked.push(String(url)); return new Response(bytes); },
  });
  assert.match(asked[0], new RegExp(`id%3D${STORE_ID}%26uc`));
  assert.equal(fetched.version, '1.2.3');
  assert.equal(fetched.id, STORE_ID);
  await access(join(fetched.dir, 'content.js'));
  await assert.rejects(access(join(fetched.dir, '_metadata')), 'Chromium refuses an unpacked folder with _metadata');
  await fetched.dispose();
  await assert.rejects(access(fetched.dir));

  const local = await prepareExtension('source', { cwd: root });
  assert.equal(local.dir, source);
  await local.dispose();
  await access(source);

  await assert.rejects(prepareExtension(STORE_ID, { fetch: async () => new Response(null, { status: 204 }) }), /no package/);
  await assert.rejects(prepareExtension('missing', { cwd: root }), /No extension manifest/);
  assert.throws(() => zipFromCrx(Buffer.from('<!doctype html> an error page')), /Not a Chrome extension package/);
});

test('shot names are checked before anything is captured', async (t) => {
  assert.deepEqual(shotNames({ shots: [{ name: 'one' }, { name: 'two' }] }, 'flow'), ['flow-one', 'flow-two']);
  assert.throws(() => shotNames({ shots: [] }, 'flow'), /nonempty/);
  assert.throws(() => shotNames({ shots: [{ name: 'one' }, { name: 'one' }] }, 'flow'), /Two shots write flow-one/);
  assert.throws(() => shotNames({ shots: [{ name: '../one' }] }, 'flow'));

  const cwd = await scratch(t);
  await assert.rejects(captureRun({ cwd, config: { recipes: {
    flow: { source: 'browser', url: 'http://127.0.0.1:1', shots: [{ name: 'one' }] },
    'flow-one': { source: 'browser', url: 'http://127.0.0.1:1' },
  } } }), /both write flow-one/);
});

test('a flow with an extension yields one still per shot from a single visit', {
  skip: !process.env.SCREEN_KIT_BROWSER_TESTS,
}, async (t) => {
  const cwd = await scratch(t);
  await fixtureExtension(join(cwd, 'extension'));
  let visits = 0;
  const server = createServer((request, response) => {
    if (request.url === '/') visits++;
    response.setHeader('content-type', 'text/html');
    response.end(`<!doctype html><body style="margin:0;background:white;height:3000px">
<p>beverages are not it.</p><p style="margin-top:1500px">Coffee is a beverage brewed from roasted beans.</p>`);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());

  const result = await captureBrowserRecipe({ cwd, out: join(cwd, 'out'), name: 'flow', scale: 1, recipe: {
    url: `http://127.0.0.1:${server.address().port}/`, extension: 'extension', viewport: [320, 240], themes: ['light'], quality: 90,
    shots: [
      { name: 'before' },
      { name: 'marked', steps: [{ click: { word: 'beverage' }, clickCount: 2 }], clip: '{ x: 0, y: 0, width: 100, height: 40 }' },
      { name: 'icon', steps: [{ clickExtensionIcon: true }, { wait: 500 }], clip: '{ x: 0, y: 0, width: 100, height: 40 }' },
      { name: 'own-page', steps: [{ goto: 'extension:/page.html' }] },
    ],
  } });

  assert.equal(visits, 1, 'later shots continue the first visit');
  assert.deepEqual(result.outputs.map(({ file }) => file.split('/').at(-1)), ['flow-before.webp', 'flow-marked.webp', 'flow-icon.webp', 'flow-own-page.webp']);
  assert.deepEqual((await readdir(join(cwd, 'out'))).sort(), ['flow-before.webp', 'flow-icon.webp', 'flow-marked.webp', 'flow-own-page.webp']);
  assert.deepEqual(result.source.extension, { version: '1.2.3' });
  assert.deepEqual([result.outputs[1].width, result.outputs[1].height], [100, 40]);
  const [before, marked, icon, own] = await Promise.all(result.outputs.map(({ file }) => centreColour(file)));
  assert.ok(before.every((channel) => channel > 240), 'nothing happened yet');
  assert.ok(marked[1] > 90 && marked[0] < 40 && marked[2] < 40, `the whole word below the fold was selected: ${marked}`);
  assert.ok(icon[0] > 200 && icon[2] > 200 && icon[1] < 60, `the toolbar icon reached the page: ${icon}`);
  assert.ok(own[2] > 200 && own[0] < 60 && own[1] < 60, `the extension's own page opened: ${own}`);

  await assert.rejects(captureBrowserRecipe({ cwd, out: join(cwd, 'out'), name: 'flow', scale: 1, recipe: {
    url: `http://127.0.0.1:${server.address().port}/`, viewport: [320, 240],
    shots: [{ name: 'missing', steps: [{ click: { word: 'tea', timeout: 300 } }] }],
  } }), /flow, shot missing: No visible word "tea"/);
});

test('a drag selects exactly the words between two edges, also across lines', {
  skip: !process.env.SCREEN_KIT_BROWSER_TESTS,
}, async (t) => {
  const cwd = await scratch(t);
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(`<!doctype html><body style="margin:0;background:white;height:3000px"><p style="margin-top:1500px;width:120px">
Coffee is steeped in hot water before being filtered out. It is <b>served</b> hot.</p>
<script>addEventListener('mouseup', (event) => {
  const text = getSelection().toString();
  if (event.isTrusted) document.body.style.background = { 'filtered out': 'lime', 'before being filtered out. It is served': 'blue' }[text] ?? 'red';
})</script>`);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  let takes = 0; // sharp caches by path, so each take gets its own file.
  const capture = (drag) => captureBrowserRecipe({ cwd, out: join(cwd, 'out'), name: `drag-${++takes}`, scale: 1, recipe: {
    url: `http://127.0.0.1:${server.address().port}/`, viewport: [320, 240], clip: '{ x: 200, y: 0, width: 100, height: 40 }',
    steps: [{ drag }],
  } });

  const phrase = { word: 'filtered out' };
  const [red, green, blue] = await centreColour((await capture({ from: { ...phrase, edge: 'start' }, to: { ...phrase, edge: 'end' } })).file);
  assert.ok(green > 200 && red < 160 && blue < 160, `one phrase: ${[red, green, blue]}`);
  const across = await centreColour((await capture({ from: { word: 'before', edge: 'start' }, to: { word: 'served', edge: 'end' } })).file);
  assert.ok(across[2] > 200 && across[0] < 90 && across[1] < 90, `several lines and elements: ${across}`);
  await assert.rejects(capture({ from: phrase }), /drag needs from and to/);
  await assert.rejects(capture({ from: { ...phrase, edge: 'left' }, to: phrase }), /edge must be/);
});

test('best-effort images let a page with a dead image through, required ones do not', {
  skip: !process.env.SCREEN_KIT_BROWSER_TESTS,
}, async (t) => {
  const cwd = await scratch(t);
  const server = createServer((request, response) => {
    if (request.url !== '/') return response.writeHead(404).end();
    response.setHeader('content-type', 'text/html');
    response.end('<!doctype html><body style="margin:0"><img src="/dead.png" width="50" height="50">');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const capture = (images) => captureBrowserRecipe({ cwd, out: join(cwd, 'out'), name: 'dead', scale: 1, recipe: {
    url: `http://127.0.0.1:${server.address().port}/`, viewport: [320, 240], images,
  } });
  assert.equal((await capture('best-effort')).width, 320);
  await assert.rejects(capture(undefined), /An image failed to load/);
  await assert.rejects(capture('never'), /images must be/);
});
