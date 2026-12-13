import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileExists } from './fs-paths.mjs';

const run = promisify(execFile);
const STORE_ID = /^[a-p]{32}$/;
const WORKER_TIMEOUT = 15000;

/** Fields a browser still understands and a recording would silently drop. */
export function rejectStillsOnly(name, recipe) {
  for (const key of ['extension', 'shots'])
    if (recipe?.[key] !== undefined) throw Error(`${name}: ${key} is for browser stills, not recorded takes`);
}

/** The zip inside a Chrome Web Store package (CRX3: magic, version, header length, header, zip). */
export function zipFromCrx(bytes) {
  if (bytes.length < 12 || bytes.toString('latin1', 0, 4) !== 'Cr24') throw Error('Not a Chrome extension package');
  const version = bytes.readUInt32LE(4);
  if (version !== 3) throw Error(`Unsupported Chrome extension package version: ${version}`);
  return bytes.subarray(12 + bytes.readUInt32LE(8));
}

/**
 * An unpacked extension ready to load: a folder as it is, or a Chrome Web Store id downloaded at its current
 * version. Nothing is cached: a capture of somebody else's extension should show what the store serves today,
 * and `version` says which one that was.
 */
export async function prepareExtension(extension, { cwd = process.cwd(), chromiumVersion = '140.0', fetch: get = fetch, signal } = {}) {
  if (typeof extension !== 'string' || !extension) throw Error('extension must be a Chrome Web Store id or an unpacked folder');
  if (!STORE_ID.test(extension)) {
    const dir = resolve(cwd, extension);
    if (!(await fileExists(join(dir, 'manifest.json'))))
      throw Error(`No extension manifest in ${dir}: give a Chrome Web Store id or an unpacked folder`);
    return { dir, ...(await describe(dir)), dispose: async () => {} };
  }

  const url = new URL('https://clients2.google.com/service/update2/crx');
  url.search = new URLSearchParams({
    response: 'redirect', prodversion: chromiumVersion, acceptformat: 'crx3', x: `id=${extension}&uc`,
  }).toString();
  const response = await get(url, signal ? { signal } : {});
  if (!response.ok || response.status === 204)
    throw Error(`The Chrome Web Store has no package for ${extension} (HTTP ${response.status})`);

  const root = await mkdtemp(join(tmpdir(), 'screen-kit-extension-'));
  const dispose = () => rm(root, { recursive: true, force: true });
  try {
    const zip = join(root, 'package.zip');
    const dir = join(root, 'unpacked');
    await writeFile(zip, zipFromCrx(Buffer.from(await response.arrayBuffer())));
    await run('unzip', ['-q', zip, '-d', dir], signal ? { signal } : {});
    // The store's signatures: Chromium refuses an unpacked folder with a reserved `_` name in it.
    await rm(join(dir, '_metadata'), { recursive: true, force: true });
    return { dir, id: extension, ...(await describe(dir)), dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

async function describe(dir) {
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  return {
    version: manifest.version,
    hasWorker: Boolean(manifest.background?.service_worker),
    origin: `chrome-extension://${await loadedId(dir, manifest)}`,
  };
}

/**
 * The id Chromium gives an unpacked extension: from the manifest's `key` when it has one, else from the folder's
 * real path. A store package unpacked here gets a path id too, not its store id.
 */
export async function loadedId(dir, manifest) {
  const source = typeof manifest.key === 'string' ? Buffer.from(manifest.key, 'base64') : await realpath(dir);
  const hex = createHash('sha256').update(source).digest('hex').slice(0, 32);
  return [...hex].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join('');
}

const NOT_LOADED = 'The extension did not start. Google Chrome ignores --load-extension: use Playwright\'s Chromium (bunx playwright-core install chromium)';

/**
 * A fresh profile with the extension running. Chromium runs extensions only in a persistent context, so each
 * capture gets a browser of its own instead of a context in a shared one. `page` is the tab the browser opened with.
 */
export async function launchWithExtension({ chromium, extension, launch, context: contextOptions, signal }) {
  const profile = await mkdtemp(join(tmpdir(), 'screen-kit-profile-'));
  let context = null;
  const close = async () => {
    await context?.close().catch(() => {});
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  const aborted = () => signal?.aborted && Error('Browser capture aborted', { cause: signal.reason });
  try {
    context = await chromium.launchPersistentContext(profile, {
      ...launch,
      ...contextOptions,
      args: [...(launch.args ?? []), `--disable-extensions-except=${extension.dir}`, `--load-extension=${extension.dir}`],
    });
    if (aborted()) throw aborted();
    // Every extension serves its own manifest, worker or not: a browser that skipped loading it answers with an error.
    const page = context.pages()[0] ?? await context.newPage();
    if (!(await page.goto(`${extension.origin}/manifest.json`).then((response) => response?.ok(), () => false)))
      throw Error(NOT_LOADED);
    await page.goto('about:blank');
    let worker = null;
    if (extension.hasWorker) {
      worker = context.serviceWorkers()[0]
        ?? await context.waitForEvent('serviceworker', { timeout: WORKER_TIMEOUT }).catch(() => null);
      if (aborted()) throw aborted();
      if (!worker) throw Error('The extension loaded, but its service worker did not start');
    }
    return { context, page, origin: extension.origin, worker, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * What a click on the extension's toolbar icon does in the current tab. The toolbar is the browser's own window, out of
 * any page's reach, so the extension gets the event Chrome would send it.
 */
export async function clickExtensionIcon(worker) {
  if (!worker) throw Error('clickExtensionIcon needs a recipe with an extension that has a service worker');
  const popup = await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const page = await chrome.action.getPopup({ tabId: tab.id });
    if (!page) chrome.action.onClicked.dispatch(tab);
    return page;
  });
  if (popup) throw Error(`This icon opens a popup: photograph it with { goto: 'extension:${new URL(popup).pathname}' }`);
}
