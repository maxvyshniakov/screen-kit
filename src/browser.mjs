import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { stack } from './images.mjs';
import { resolveChromiumExecutable } from './internal/chromium.mjs';
import { clickExtensionIcon, launchWithExtension, prepareExtension, rejectStillsOnly } from './internal/extension.mjs';

export { resolveChromiumExecutable };

const toAbortError = (sig, fallback = 'Browser capture aborted') => {
  if (sig?.reason instanceof Error) return sig.reason;
  const message = typeof sig?.reason === 'string' && sig.reason.length > 0 ? sig.reason : fallback;
  return new DOMException(message, 'AbortError');
};

const sleep = (milliseconds, signal) => {
  if (signal?.aborted) return Promise.reject(toAbortError(signal));
  const ms = Math.max(0, milliseconds);
  if (ms === 0) return Promise.resolve();
  return new Promise((done, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(toAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      done();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

const MODIFIER_MAP = new Map([
  ['meta', 'Meta'], ['cmd', 'Meta'], ['command', 'Meta'], ['super', 'Meta'],
  ['control', 'Control'], ['ctrl', 'Control'],
  ['alt', 'Alt'], ['option', 'Alt'], ['opt', 'Alt'],
  ['shift', 'Shift'],
]);

// Trusted recipe expressions run in the page with these geometric helpers.
export const helpers = String.raw`
const $ = {
  one: (selector, root = document) => root.querySelector(selector),
  all: (selector, root = document) => [...root.querySelectorAll(selector)],
  text(selector, text, root = document) {
    const found = [...root.querySelectorAll(selector)].filter(e => e.textContent.trim().startsWith(text));
    return found.find(e => !found.some(o => o !== e && e.contains(o))) ?? null;
  },
  section(heading) {
    const code = [...document.querySelectorAll('#storybook-root code, #storybook-root button')]
      .find(e => e.textContent.trim().startsWith(heading));
    return code?.closest('section') ?? code?.closest('button')?.parentElement ?? code?.parentElement ?? null;
  },
  box(...items) {
    const rects = items.flat(Infinity).filter(Boolean).flatMap(e =>
      getComputedStyle(e).display === 'contents' ? [...e.children].map(c => c.getBoundingClientRect()) : [e.getBoundingClientRect()])
      .filter(r => r.width && r.height);
    if (!rects.length) throw Error('clip matched nothing');
    const x = Math.min(...rects.map(r => r.left)), y = Math.min(...rects.map(r => r.top));
    return {x:x+scrollX,y:y+scrollY,width:Math.max(...rects.map(r=>r.right))-x,height:Math.max(...rects.map(r=>r.bottom))-y};
  },
  pad(r, top, right = top, bottom = top, left = right) {
    return {x:r.x-left,y:r.y-top,width:r.width+left+right,height:r.height+top+bottom};
  },
  content(root = '#storybook-root') {
    const r = typeof root === 'string' ? document.querySelector(root) : root;
    return [...r.querySelectorAll('*')].filter(e => e.closest('svg') ? e.tagName === 'svg' : !e.children.length && (e.textContent.trim() || e.tagName === 'IMG'));
  },
  ratio(r, ratio) {
    if (r.width/r.height > ratio) {const height=r.width/ratio;return {...r,y:r.y-(height-r.height)/2,height};}
    const width=r.height*ratio;return {...r,x:r.x-(width-r.width)/2,width};
  },
  click(target) {
    const e=typeof target==='string'?document.querySelector(target):target;
    if(!e) throw Error('nothing to click: '+target);
    for(const type of ['pointerdown','mousedown','pointerup','mouseup','click'])
      e.dispatchEvent(new(type.startsWith('pointer')?PointerEvent:MouseEvent)(type,{bubbles:true,cancelable:true,button:0,pointerType:'mouse',isPrimary:true}));
  },
  wait: ms => new Promise(r=>setTimeout(r,ms)),
};`;

export function storyUrl(base, recipe, theme) {
  if (recipe.url) {
    if (base && !/^[a-z][a-z0-9+.-]*:/i.test(recipe.url)) {
      return new URL(recipe.url, base.replace(/\/$/, '') + '/').href;
    }
    return recipe.url;
  }
  if (!base || !recipe.story) throw Error('Browser recipe needs url or base and story');
  const url = new URL('iframe.html', base.replace(/\/$/, '') + '/');
  url.search = `id=${encodeURIComponent(recipe.story)}&viewMode=story&globals=theme:${encodeURIComponent(theme)}`;
  if (typeof recipe.args === 'string' && recipe.args.length > 0) {
    url.search += `&args=${recipe.args}`;
  } else if (recipe.args && typeof recipe.args === 'object' && !Array.isArray(recipe.args)) {
    const pairs = Object.entries(recipe.args)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${encodeURIComponent(key)}:${encodeURIComponent(String(value))}`);
    if (pairs.length > 0) url.search += `&args=${pairs.join(';')}`;
  }
  return url.href;
}

function validateName(name) {
  if (typeof name !== 'string' || !/^[\w][\w.-]*$/.test(name)) throw Error(`Invalid recipe name: ${name}`);
}

function normalizeColorScheme(theme) {
  if (theme === 'light' || theme === 'dark' || theme === 'no-preference') return theme;
  if (typeof theme === 'string' && theme.toLowerCase().includes('light')) return 'light';
  return 'dark';
}

function formatKeyChord(rawKey, rawModifiers = []) {
  if (typeof rawKey !== 'string' || !rawKey.length) throw Error('Keyboard action requires a non-empty key string');
  const modifiers = [];
  const addMod = (token) => {
    const canonical = MODIFIER_MAP.get(String(token).toLowerCase());
    if (!canonical) throw Error(`Unsupported key modifier: ${token}`);
    if (!modifiers.includes(canonical)) modifiers.push(canonical);
  };
  for (const mod of rawModifiers) addMod(mod);
  if (rawKey.includes('+') && rawKey.length > 1) {
    const parts = rawKey.split('+');
    const mainKey = parts.pop();
    for (const part of parts) addMod(part);
    return [...modifiers, mainKey].join('+');
  }
  return [...modifiers, rawKey].join('+');
}

const isWordTarget = target => Boolean(target) && typeof target === 'object' && typeof target.word === 'string';

/** A word or phrase in running text, which no locator can name: its centre or an `edge`, moved by the target's `offset`. */
async function wordPoint(page, { word, within = 'body', nth = 0, edge, offset, timeout = 10000 }, { scroll = true } = {}) {
  if (!word.trim()) throw Error('Word target must be non-empty');
  if (!Number.isInteger(nth) || nth < 0) throw Error('Word target nth must be a nonnegative integer');
  if (edge !== undefined && !['start', 'end'].includes(edge)) throw Error(`Word target edge must be 'start' or 'end', not ${JSON.stringify(edge)}`);
  const point = await page.waitForFunction(({ word, within, nth, edge, scroll }) => {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'gu');
    let seen = 0;
    const visited = new Set();
    for (const root of document.querySelectorAll(within)) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (visited.has(node) || ['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(node.parentElement?.tagName)) continue;
        visited.add(node);
        for (const match of node.data.matchAll(pattern)) {
          const range = document.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          if (!range.getClientRects().length || seen++ !== nth) continue;
          // A phrase can wrap: it starts on its first line and ends on its last.
          const line = () => [...range.getClientRects()].at(edge === 'end' ? -1 : 0);
          let box = line();
          if (scroll && (box.top < 0 || box.bottom > innerHeight || box.left < 0 || box.right > innerWidth)) {
            node.parentElement.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            box = line();
          }
          const x = edge === 'start' ? box.left : edge === 'end' ? box.right : box.x + box.width / 2;
          return [x, box.y + box.height / 2];
        }
      }
    }
    return null;
  }, { word, within, nth, edge, scroll }, { timeout }).then(handle => handle.jsonValue(), (error) => {
    if (error?.name !== 'TimeoutError') throw error;
    throw Error(`No visible word "${word}" in ${within}${nth ? ` (nth ${nth})` : ''}`);
  });
  const move = toPositionOption(offset) ?? { x: 0, y: 0 };
  return [point[0] + move.x, point[1] + move.y];
}

/** A target's point when it is one (`[x, y]`, `{ x, y }`, `{ word }`), else null: use its locator. */
async function pointOf(page, target, options) {
  if (isPointTarget(target)) return toPoint(target);
  return isWordTarget(target) ? wordPoint(page, target, options) : null;
}

/**
 * Where a drag starts or ends: a point or word as it is, else the middle of the element. An element's `offset` counts
 * from its top-left corner, as a click's does. With `scroll: false` the point may lie outside the window.
 */
async function dragPoint(page, target, { scroll = true } = {}) {
  const point = await pointOf(page, target, { scroll });
  if (point) return point;
  const locator = resolveLocator(page, target);
  if (scroll) await locator.scrollIntoViewIfNeeded({ timeout: target.timeout ?? 10000 });
  else await locator.waitFor({ state: 'visible', timeout: target.timeout ?? 10000 });
  const box = await locator.boundingBox();
  if (!box) throw Error(`Nothing to drag at ${JSON.stringify(target)}`);
  const move = toPositionOption(target.offset) ?? { x: box.width / 2, y: box.height / 2 };
  return [box.x + move.x, box.y + move.y];
}

/**
 * Both ends of a drag, measured at one scroll position: bring `from` into view, then, if `to` is out of it, scroll the
 * window so the two share it. Ends further apart than the window cannot be dragged between without scrolling mid-drag.
 */
async function dragEnds(page, from, to) {
  const start = await dragPoint(page, from);
  const end = await dragPoint(page, to, { scroll: false });
  const [width, height] = await page.evaluate(() => [innerWidth, innerHeight]);
  const inside = ([x, y]) => x >= 0 && x <= width && y >= 0 && y <= height;
  if (inside(start) && inside(end)) return [start, end];
  await page.evaluate(([dx, dy]) => scrollBy({ left: dx, top: dy, behavior: 'instant' }), [
    (start[0] + end[0] - width) / 2,
    (start[1] + end[1] - height) / 2,
  ]);
  const ends = [await dragPoint(page, from, { scroll: false }), await dragPoint(page, to, { scroll: false })];
  if (!ends.every(inside))
    throw Error(`drag from ${JSON.stringify(from)} to ${JSON.stringify(to)}: the two ends do not fit in the window together`);
  return ends;
}

function isPointTarget(target) {
  if (Array.isArray(target) && target.length === 2 && target.every(Number.isFinite)) return true;
  if (
    target &&
    typeof target === 'object' &&
    target.selector === undefined &&
    target.role === undefined &&
    target.text === undefined &&
    target.label === undefined &&
    target.placeholder === undefined &&
    target.testId === undefined &&
    Number.isFinite(target.x) &&
    Number.isFinite(target.y)
  ) {
    return true;
  }
  return false;
}

function toPoint(target) {
  if (Array.isArray(target)) return [target[0], target[1]];
  return [target.x, target.y];
}

function resolveLocator(page, target) {
  if (typeof target === 'string') {
    if (!target.trim()) throw Error('Locator selector string must be non-empty');
    return page.locator(target).first();
  }
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    throw Error(`Unsupported browser locator: ${JSON.stringify(target)}`);
  }

  let base = null;
  if (target.role !== undefined) {
    if (typeof target.role !== 'string' || !target.role.trim()) {
      throw Error('Locator role must be a non-empty string');
    }
    const opts = {
      ...(target.name !== undefined ? { name: target.name } : {}),
      ...(target.exact !== undefined ? { exact: Boolean(target.exact) } : {}),
    };
    base = Object.keys(opts).length > 0 ? page.getByRole(target.role, opts) : page.getByRole(target.role);
  } else if (target.label !== undefined) {
    base = target.exact !== undefined
      ? page.getByLabel(target.label, { exact: Boolean(target.exact) })
      : page.getByLabel(target.label);
  } else if (target.text !== undefined) {
    base = target.exact !== undefined
      ? page.getByText(target.text, { exact: Boolean(target.exact) })
      : page.getByText(target.text);
  } else if (target.placeholder !== undefined) {
    base = target.exact !== undefined
      ? page.getByPlaceholder(target.placeholder, { exact: Boolean(target.exact) })
      : page.getByPlaceholder(target.placeholder);
  } else if (target.testId !== undefined) {
    base = page.getByTestId(target.testId);
  } else if (target.selector !== undefined) {
    if (typeof target.selector !== 'string' || !target.selector.trim()) {
      throw Error('Locator selector must be a non-empty string');
    }
    base = page.locator(target.selector);
  } else {
    throw Error(`Unsupported browser locator: ${JSON.stringify(target)}`);
  }

  const nth = target.nth ?? 0;
  if (!Number.isInteger(nth) || nth < 0) {
    throw Error(`Invalid locator nth index: ${JSON.stringify(target.nth)}`);
  }
  if (nth === 0) {
    return typeof base.first === 'function' ? base.first() : base;
  }
  return base.nth(nth);
}

function extractInlineLocator(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.target !== undefined) return obj.target;
  if (obj.locator !== undefined) return obj.locator;
  const common = {
    ...(obj.exact !== undefined ? { exact: obj.exact } : {}),
    ...(obj.nth !== undefined ? { nth: obj.nth } : {}),
    ...(obj.timeout !== undefined ? { timeout: obj.timeout } : {}),
    ...(obj.offset !== undefined ? { offset: obj.offset } : {}),
  };
  if (obj.role !== undefined) {
    return {
      role: obj.role,
      ...(obj.name !== undefined ? { name: obj.name } : {}),
      ...common,
    };
  }
  if (obj.label !== undefined) return { label: obj.label, ...common };
  if (obj.placeholder !== undefined) return { placeholder: obj.placeholder, ...common };
  if (obj.testId !== undefined) return { testId: obj.testId, ...common };
  if (obj.selector !== undefined) return { selector: obj.selector, ...common };
  return null;
}

function toPositionOption(offset) {
  if (!offset) return undefined;
  if (Array.isArray(offset) && offset.length === 2 && offset.every(Number.isFinite)) {
    return { x: offset[0], y: offset[1] };
  }
  if (typeof offset === 'object' && Number.isFinite(offset.x) && Number.isFinite(offset.y)) {
    return { x: offset.x, y: offset.y };
  }
  return undefined;
}

/** The names a recipe's shots write, `<recipe>-<shot>`, checked before anything is captured. */
export function shotNames(recipe, name) {
  if (recipe.shots === undefined) return [];
  if (!Array.isArray(recipe.shots) || !recipe.shots.length) throw Error('Browser shots must be a nonempty array');
  const names = recipe.shots.map((shot) => {
    if (!shot || typeof shot !== 'object' || Array.isArray(shot)) throw Error(`A shot is an object with a name, not ${JSON.stringify(shot)}`);
    validateName(shot.name);
    return `${name}-${shot.name}`;
  });
  const twice = names.find((item, index) => names.indexOf(item) !== index);
  if (twice) throw Error(`Two shots write ${twice}: rename one`);
  return names;
}

export async function createBrowserCapture({
  cwd = process.cwd(),
  out,
  scale = 3,
  executablePath,
  playwright,
  writeFrame,
  headless = true,
  signal,
  supervisor,
} = {}) {
  if (!out) throw Error('Browser capture needs an output directory');
  if (!Number.isFinite(scale) || scale <= 0) throw Error('Browser scale must be positive');
  cwd = resolve(cwd);
  out = resolve(cwd, out);
  await mkdir(out, { recursive: true });

  let browser = null;
  let activeContext = null;
  let closeExtensionContext = null;
  let extensionOrigin = null;
  let extensionWorker = null;
  const extensions = new Map();

  const onSignalAbort = () => {
    void close();
  };
  if (signal) {
    if (signal.aborted) {
      throw toAbortError(signal);
    }
    signal.addEventListener('abort', onSignalAbort, { once: true });
  }

  const launchOptions = (recipe, resolvedExecutable) => ({
    headless,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    ...(resolvedExecutable ? { executablePath: resolvedExecutable } : {}),
    args: [
      '--force-color-profile=display-p3-d65',
      ...(recipe?.browserArgs ?? []),
    ],
  });

  /** Playwright's Chromium driver and the executable it launches. */
  async function driver() {
    const { chromium } = playwright ?? await import('playwright-core');
    const resolvedExecutable = playwright
      ? executablePath
      : resolveChromiumExecutable({ playwrightChromium: chromium, executablePath });
    return { chromium, resolvedExecutable };
  }

  async function ensureBrowser(recipe) {
    if (signal?.aborted) throw toAbortError(signal);
    if (browser) return browser;
    const { chromium, resolvedExecutable } = await driver();
    browser = await chromium.launch(launchOptions(recipe, resolvedExecutable));
    if (signal?.aborted) {
      await close();
      throw toAbortError(signal);
    }
    await supervisor?.trackNewChildren({ adoptLabel: 'screen-kit browser' });
    return browser;
  }

  async function closeActiveContext() {
    if (!activeContext) return;
    const ctx = activeContext;
    const closeExtension = closeExtensionContext;
    activeContext = null;
    closeExtensionContext = null;
    extensionOrigin = null;
    extensionWorker = null;
    if (closeExtension) await closeExtension();
    else await ctx.close().catch(() => {});
  }

  /** A browser of its own with the recipe's extension running, and the tab it opened with. */
  async function openExtensionContext(recipe, context) {
    const { chromium, resolvedExecutable } = await driver();
    if (!extensions.has(recipe.extension))
      extensions.set(recipe.extension, await prepareExtension(recipe.extension, { cwd, ...(signal ? { signal } : {}) }));
    const session = await launchWithExtension({
      chromium,
      extension: extensions.get(recipe.extension),
      launch: launchOptions(recipe, resolvedExecutable),
      context,
      ...(signal ? { signal } : {}),
    });
    activeContext = session.context;
    closeExtensionContext = session.close;
    extensionOrigin = session.origin;
    extensionWorker = session.worker;
    if (signal?.aborted) {
      await closeActiveContext();
      throw toAbortError(signal);
    }
    await supervisor?.trackNewChildren({ adoptLabel: 'screen-kit browser' });
    return session.page;
  }

  const evaluate = (page, code) => page.evaluate(`(async()=>{${code}})()`);

  async function ready(page, recipe) {
    const selector = recipe.ready ?? (recipe.story ? '#storybook-root' : 'body');
    const timeout = recipe.readyTimeout ?? 20000;
    const checkStoryChildren = Boolean(recipe.story && !recipe.ready);
    const images = recipe.images ?? 'required';
    if (!['required', 'best-effort'].includes(images)) throw Error(`images must be 'required' or 'best-effort', not ${JSON.stringify(images)}`);
    await page.evaluate(async ({ sel, limit, imageLimit, storyChildren, imagesRequired }) => {
      const until = async (test, label, within = limit) => {
        const deadline = Date.now() + within;
        while (!test()) {
          if (Date.now() > deadline) throw Error('Capture readiness timed out: ' + label);
          await new Promise((r) => setTimeout(r, 50));
        }
      };
      await until(() => {
        const el = document.querySelector(sel);
        return storyChildren ? Boolean(el?.childElementCount) : Boolean(el);
      }, 'mounted content');
      await Promise.race([
        document.fonts.ready,
        new Promise((_, reject) => setTimeout(() => reject(Error('Fonts did not load')), limit)),
      ]);
      if (!imagesRequired) {
        // Somebody else's page: a tracker or a dead link must not stop the capture, so give what is in view a moment.
        // An image still loading may have no size yet: its place on the page counts, not its box.
        const inView = [...document.images].filter((image) => {
          if (image.checkVisibility && !image.checkVisibility()) return false;
          const box = image.getBoundingClientRect();
          return box.bottom >= 0 && box.top <= innerHeight && box.right >= 0 && box.left <= innerWidth;
        });
        await until(() => inView.every((image) => image.complete), 'images', imageLimit).catch(() => {});
        await Promise.allSettled(inView.filter((image) => image.naturalWidth).map((image) => image.decode()));
        return true;
      }
      for (const image of document.images) image.loading = 'eager';
      await until(() => [...document.images].every((i) => i.complete), 'images');
      if ([...document.images].some((i) => !i.naturalWidth)) throw Error('An image failed to load');
      await Promise.all([...document.images].map((i) => i.decode()));
      await new Promise((r) => setTimeout(r, 100));
      return true;
    }, { sel: selector, limit: timeout, imageLimit: Math.min(timeout, 5000), storyChildren: checkStoryChildren, imagesRequired: images === 'required' });
  }

  /**
   * Opens `url`; `extension:/page.html` is a page of the recipe's extension, whose id differs per profile, and a
   * relative URL is resolved against the page, as a link would be.
   */
  async function goTo(page, url, recipe = {}) {
    const target = String(url);
    if (target.startsWith('extension:') && !extensionOrigin) throw Error(`${target} needs a recipe with an extension`);
    const href = target.startsWith('extension:')
      ? new URL(target.slice('extension:'.length), `${extensionOrigin}/`).href
      : URL.canParse(target) ? target : new URL(target, page.url()).href;
    await page.goto(href, { waitUntil: 'load', timeout: recipe.gotoTimeout ?? Math.max(10000, recipe.readyTimeout ?? 30000) });
    await ready(page, recipe);
  }

  /**
   * How a `{ goto }` step waits for its page: the recipe's images and timeouts, unless the step gives its own. The
   * recipe's `ready` selector and story belong to its first page, so only the step's own `ready` applies.
   */
  const gotoRecipe = (recipe, action) => {
    const own = (key) => action[key] ?? recipe[key];
    return Object.fromEntries(
      [['images', own('images')], ['readyTimeout', own('readyTimeout')], ['gotoTimeout', own('gotoTimeout')], ['ready', action.ready]]
        .filter(([, value]) => value !== undefined),
    );
  };

  async function step(page, action, recipe = {}) {
    if (Array.isArray(action)) {
      const [cmd, first, second] = action;
      if (cmd === 'click') {
        if (isPointTarget(first)) {
          const [x, y] = toPoint(first);
          return page.mouse.click(x, y);
        }
        return resolveLocator(page, first).click({ timeout: first?.timeout ?? 10000 });
      }
      if (cmd === 'press') {
        return page.keyboard.press(formatKeyChord(String(first)));
      }
      if (cmd === 'fill') {
        return resolveLocator(page, first).fill(String(second ?? ''), { timeout: first?.timeout ?? 10000 });
      }
      if (cmd === 'type') {
        if (second !== undefined) {
          await resolveLocator(page, first).click({ timeout: first?.timeout ?? 10000 });
          return page.keyboard.type(String(second));
        }
        return page.keyboard.type(String(first ?? ''));
      }
      if (cmd === 'hover') {
        if (isPointTarget(first)) {
          const [x, y] = toPoint(first);
          return page.mouse.move(x, y);
        }
        return resolveLocator(page, first).hover({ timeout: first?.timeout ?? 10000 });
      }
      if (cmd === 'mouse' && first === 'move') {
        return page.mouse.move(Number(second), Number(action[3] ?? 0));
      }
      if (cmd === 'wait') {
        return sleep(Number(first ?? 0), signal);
      }
      throw Error(`Unsupported browser command array: ${JSON.stringify(action)}`);
    }

    if (typeof action === 'string') {
      return evaluate(page, `${helpers}\n${action}`);
    }

    if (!action || typeof action !== 'object') {
      throw Error('Invalid browser action');
    }

    if (action.command) {
      return step(page, action.command, recipe);
    }

    if (action.goto !== undefined) return goTo(page, action.goto, gotoRecipe(recipe, action));
    if (action.clickExtensionIcon) {
      await page.bringToFront();
      return clickExtensionIcon(extensionWorker);
    }

    const stepKind = typeof action.type === 'string' && [
      'click', 'dblclick', 'hover', 'move', 'fill', 'key', 'eval', 'wait', 'pause',
    ].includes(action.type) && (
      action.target !== undefined ||
      action.click !== undefined ||
      action.hover !== undefined ||
      action.to !== undefined ||
      action.value !== undefined ||
      action.key !== undefined ||
      action.press !== undefined ||
      action.eval !== undefined ||
      action.wait !== undefined ||
      action.pause !== undefined ||
      action.duration !== undefined
    )
      ? action.type
      : (action.type === 'type' && action.text !== undefined ? 'type-step' : null);

    if (action.eval !== undefined || stepKind === 'eval') {
      return evaluate(page, `${helpers}\n${action.eval}`);
    }

    if (action.wait !== undefined || action.pause !== undefined || stepKind === 'wait' || stepKind === 'pause') {
      if (typeof action.wait === 'string' || (action.wait && typeof action.wait === 'object')) {
        return resolveLocator(page, action.wait).waitFor({
          state: 'visible',
          timeout: action.timeout ?? action.wait?.timeout ?? 10000,
        });
      }
      const ms = action.wait !== undefined
        ? Number(action.wait)
        : Number(action.pause ?? action.duration ?? 0) * 1000;
      if (!Number.isFinite(ms) || ms < 0) throw Error(`Invalid wait duration: ${JSON.stringify(action)}`);
      return sleep(ms, signal);
    }

    if (action.key !== undefined || action.press !== undefined || stepKind === 'key') {
      const chord = formatKeyChord(action.key ?? action.press, action.modifiers);
      return page.keyboard.press(chord);
    }

    if (action.click !== undefined || stepKind === 'click' || stepKind === 'dblclick') {
      const target = action.click ?? action.target;
      const clickCount = action.clickCount ?? (stepKind === 'dblclick' ? 2 : 1);
      const button = action.button ?? 'left';
      const point = await pointOf(page, target);
      if (point) return page.mouse.click(...point, { button, clickCount });
      const position = toPositionOption(action.offset ?? target?.offset);
      return resolveLocator(page, target).click({
        button,
        clickCount,
        timeout: target?.timeout ?? action.timeout ?? 10000,
        ...(position ? { position } : {}),
      });
    }

    if (action.drag !== undefined) {
      const { from, to, button = 'left' } = action.drag ?? {};
      if (from === undefined || to === undefined) throw Error(`drag needs from and to: ${JSON.stringify(action)}`);
      const [start, end] = await dragEnds(page, from, to);
      await page.mouse.move(...start);
      await page.mouse.down({ button });
      await page.mouse.move(...end, { steps: 12 });
      return page.mouse.up({ button });
    }

    if (action.hover !== undefined || (action.move !== undefined && typeof action.move !== 'boolean') || stepKind === 'hover' || stepKind === 'move') {
      const target = action.hover ?? action.to ?? action.target ?? action.move;
      const point = await pointOf(page, target);
      if (point) return page.mouse.move(...point);
      const position = toPositionOption(action.offset ?? target?.offset);
      return resolveLocator(page, target).hover({
        timeout: target?.timeout ?? action.timeout ?? 10000,
        ...(position ? { position } : {}),
      });
    }

    if (action.fill !== undefined || stepKind === 'fill') {
      let target = null;
      let value = '';
      if (typeof action.fill === 'string') {
        value = action.fill;
        target = extractInlineLocator(action);
      } else if (action.fill && typeof action.fill === 'object') {
        const fillObj = action.fill;
        const explicitTarget = extractInlineLocator(fillObj) ?? extractInlineLocator(action);
        if (explicitTarget) {
          target = explicitTarget;
          value = String(fillObj.value ?? (fillObj.target !== undefined || fillObj.locator !== undefined ? fillObj.text : undefined) ?? action.value ?? action.text ?? '');
        } else if (fillObj.text !== undefined && fillObj.value !== undefined) {
          target = { text: fillObj.text, ...(fillObj.exact !== undefined ? { exact: fillObj.exact } : {}), ...(fillObj.nth !== undefined ? { nth: fillObj.nth } : {}) };
          value = String(fillObj.value);
        } else {
          throw Error(`Invalid fill action: ${JSON.stringify(action)}`);
        }
      } else if (stepKind === 'fill') {
        target = extractInlineLocator(action);
        value = String(action.value ?? action.text ?? '');
      }
      const loc = target ? resolveLocator(page, target) : page.locator(':focus').first();
      return loc.fill(value, { timeout: target?.timeout ?? action.timeout ?? 10000 });
    }

    if (stepKind === 'type-step' || action.type !== undefined) {
      let target = null;
      let text = '';
      let delay = action.delay ?? action.delayMs ?? 0;
      if (stepKind === 'type-step') {
        target = extractInlineLocator(action);
        text = String(action.text);
      } else if (typeof action.type === 'string') {
        text = action.type;
        target = extractInlineLocator(action);
      } else if (action.type && typeof action.type === 'object') {
        const typeObj = action.type;
        delay = typeObj.delay ?? typeObj.delayMs ?? delay;
        if (typeObj.target !== undefined || typeObj.locator !== undefined) {
          target = typeObj.target ?? typeObj.locator;
          text = String(typeObj.text ?? typeObj.value ?? action.text ?? action.value ?? '');
        } else {
          const inlineLoc = extractInlineLocator(typeObj);
          if (inlineLoc) {
            target = inlineLoc;
            text = String(typeObj.text ?? typeObj.value ?? action.text ?? action.value ?? '');
          } else if (typeObj.text !== undefined && typeObj.value !== undefined) {
            target = { text: typeObj.text };
            text = String(typeObj.value);
          } else {
            throw Error(`Invalid type action: ${JSON.stringify(action)}`);
          }
        }
      } else {
        throw Error(`Invalid type action: ${JSON.stringify(action)}`);
      }
      if (target) {
        await resolveLocator(page, target).click({ timeout: target?.timeout ?? action.timeout ?? 10000 });
      }
      return page.keyboard.type(text, ...(delay > 0 ? [{ delay }] : []));
    }

    throw Error(`Unknown browser action: ${JSON.stringify(action)}`);
  }

  async function open(url, viewport, recipe, theme = 'dark', effectiveScale = scale) {
    const [width, height] = viewport ?? [1440, 810];
    if (![width, height].every((value) => Number.isFinite(value) && value > 0)) {
      throw Error('Invalid browser viewport');
    }
    if (!Number.isFinite(effectiveScale) || effectiveScale <= 0) {
      throw Error('Browser scale must be positive');
    }

    const contextOptions = {
      viewport: { width: Math.round(width), height: Math.round(height) },
      deviceScaleFactor: effectiveScale,
      colorScheme: normalizeColorScheme(theme),
    };
    let firstPage = null;
    if (recipe.extension) {
      await closeActiveContext();
      firstPage = await openExtensionContext(recipe, contextOptions);
    } else {
      const activeBrowser = await ensureBrowser(recipe);
      await closeActiveContext();
      activeContext = await activeBrowser.newContext(contextOptions);
    }

    // A browser of its own opens with a tab: use it, or the extension's toolbar acts on a blank one.
    const page = firstPage ?? await activeContext.newPage();
    await goTo(page, url, recipe);
    for (const action of recipe.prepare ?? []) await step(page, action, recipe);
    for (const action of recipe.setup ?? []) await step(page, action, recipe);
    return page;
  }

  async function shoot(url, viewport, recipe, file, theme = 'dark', effectiveScale = scale) {
    if (signal?.aborted) throw toAbortError(signal);
    const effectiveViewport = viewport ?? [1440, 810];
    const page = await open(url, effectiveViewport, recipe, theme, effectiveScale);
    try {
      await still(page, effectiveViewport, recipe, file, effectiveScale);
    } finally {
      await closeActiveContext();
    }
  }

  /** Runs the recipe's steps in the open page, then saves what it shows. */
  async function still(page, effectiveViewport, recipe, file, effectiveScale) {
    for (const action of recipe.steps ?? []) {
      if (signal?.aborted) throw toAbortError(signal);
      await step(page, action, recipe);
    }
    if (signal?.aborted) throw toAbortError(signal);
    await page.mouse.move(0, 0);
    await sleep(recipe.settle ?? 500, signal);
    if (signal?.aborted) throw toAbortError(signal);
    await ready(page, recipe); // Interactions may have mounted new fonts or images.
    if (signal?.aborted) throw toAbortError(signal);
    if (!recipe.clip) {
      await page.screenshot({ path: file, type: 'png' });
      return;
    }
    const crop = await evaluate(page, `${helpers}\nreturn (${recipe.clip});`);
    const bands = Array.isArray(crop) ? crop : [crop];
    if (
      !bands.length ||
      bands.some((band) =>
        !band ||
        !['x', 'y', 'width', 'height'].every((key) => Number.isFinite(band[key])) ||
        band.width <= 0 ||
        band.height <= 0
      )
    ) {
      throw Error('Invalid crop rectangles');
    }
    const bottom = Math.max(...bands.map((band) => band.y + band.height));
    const full = `${file}.full.png`;
    try {
      await page.screenshot({
        path: full,
        type: 'png',
        fullPage: bottom > effectiveViewport[1],
      });
      const fullBuffer = await readFile(full);
      const pageMeta = await sharp(fullBuffer).metadata();
      const pieces = await Promise.all(bands.map(async (band) => {
        const left = Math.max(0, Math.round(band.x * effectiveScale));
        const top = Math.max(0, Math.round(band.y * effectiveScale));
        const right = Math.min(pageMeta.width, Math.round((band.x + band.width) * effectiveScale));
        const end = Math.min(pageMeta.height, Math.round((band.y + band.height) * effectiveScale));
        if (right <= left || end <= top) throw Error('Crop is outside the captured page');
        return sharp(fullBuffer)
          .keepIccProfile()
          .extract({ left, top, width: right - left, height: end - top })
          .png()
          .toBuffer();
      }));
      if (signal?.aborted) throw toAbortError(signal);
      await stack(pieces, file);
    } finally {
      await rm(full, { force: true });
    }
  }

  async function captureVideo(name, recipe, base) {
    if (signal?.aborted) throw toAbortError(signal);
    rejectStillsOnly(name, recipe);
    if (recipe.frame || recipe.clip || (recipe.themes?.length ?? 1) > 1) {
      throw Error('Video capture currently needs one uncropped browser viewport');
    }
    const duration = recipe.duration ?? 5;
    const fps = recipe.fps ?? 30;
    if (!Number.isFinite(duration) || duration <= 0 || duration > 600 || !Number.isInteger(fps) || fps < 1 || fps > 60) {
      throw Error('Invalid video duration or fps');
    }
    const format = recipe.format ?? recipe.output?.format ?? 'webm';
    if (!['webm', 'mp4'].includes(format)) {
      throw Error(`Unsupported browser recording format: ${format}`);
    }
    const effectiveScale = recipe.deviceScaleFactor ?? recipe.scale ?? scale;
    const theme = recipe.themes?.[0] ?? 'dark';
    const url = storyUrl(base, recipe, theme);
    const viewport = recipe.viewport ?? [1440, 810];
    const framesDir = join(out, `.browser-video-${randomUUID()}`);
    await mkdir(framesDir, { recursive: true });

    const page = await open(url, viewport, recipe, theme, effectiveScale);
    let cdp = null;
    try {
      await ready(page, recipe);
      await page.mouse.move(0, 0);

      cdp = await activeContext.newCDPSession(page);
      const { encodeScreencastFrames, startCdpScreencastCapture } = await import('./take-browser.mjs');
      const screencast = await startCdpScreencastCapture({
        cdp,
        framesDir,
        maxWidth: Math.round(viewport[0] * effectiveScale),
        maxHeight: Math.round(viewport[1] * effectiveScale),
        format: 'jpeg',
        quality: 92,
        ...(writeFrame ? { writeFrame } : {}),
        ...(signal ? { signal } : {}),
      });

      const start = screencast.startMs;
      const file = join(out, `${name}.${format}`);
      const events = [];
      let settledWrites = [];
      try {
        let previous = 0;
        for (const action of recipe.steps ?? []) {
          if (signal?.aborted) throw toAbortError(signal);
          const at = action && typeof action === 'object' && !Array.isArray(action) ? action.at ?? previous : previous;
          if (!Number.isFinite(at) || at < previous || at > duration) {
            throw Error('Browser recording action times must be ordered and within duration');
          }
          await sleep(Math.max(0, at * 1000 - (performance.now() - start)), signal);
          if (signal?.aborted) throw toAbortError(signal);
          const actionAt = (performance.now() - start) / 1000;
          await step(page, action, recipe);
          events.push({ at: Math.max(actionAt, (performance.now() - start) / 1000), action });
          previous = at;
        }
        await sleep(Math.max(0, duration * 1000 - (performance.now() - start)), signal);
        await sleep(40, signal);
      } finally {
        settledWrites = await screencast.stop();
      }

      if (signal?.aborted) throw toAbortError(signal);
      const rejectedWrite = settledWrites.find((result) => result.status === 'rejected');
      if (rejectedWrite) throw rejectedWrite.reason;
      const encoded = await encodeScreencastFrames({
        initialFrameFile: screencast.initialFrameFile,
        rawFrames: screencast.rawFrames,
        framesDir,
        outputFile: file,
        format,
        fps,
        targetDuration: duration,
        colorSpace: recipe.colorSpace ?? 'srgb',
        ...(signal ? { signal } : {}),
      });

      return {
        file,
        width: encoded.width,
        height: encoded.height,
        duration,
        fps,
        videoInput: file,
        events,
        source: { url, scale: effectiveScale, format, kind: 'browser-recording' },
      };
    } finally {
      await cdp?.detach().catch(() => {});
      await closeActiveContext();
      await rm(framesDir, { recursive: true, force: true });
    }
  }

  async function capture(name, recipe, base) {
    if (signal?.aborted) throw toAbortError(signal);
    validateName(name);
    if (recipe?.driver === 'agent-browser') {
      throw Error(
        `${name}: driver "agent-browser" is no longer supported; built-in playwright-core browser capture replaced it (remove driver: "agent-browser")`
      );
    }
    const requestedFormat = recipe.format ?? recipe.output?.format;
    if (['webm', 'mp4'].includes(requestedFormat)) {
      return captureVideo(name, recipe, base);
    }
    if (requestedFormat !== undefined && !['webp', 'png'].includes(requestedFormat)) {
      throw Error(`Unsupported browser format: ${requestedFormat}`);
    }
    if (recipe.shots !== undefined) return captureShots(name, recipe, base);

    const effectiveScale = recipe.deviceScaleFactor ?? recipe.scale ?? scale;
    const themes = recipe.themes ?? ['dark'];
    const raws = [];
    const urls = [];

    for (const theme of themes) {
      if (signal?.aborted) throw toAbortError(signal);
      const file = join(out, `${name}.${theme}.png`);
      if (recipe.frame) {
        const parts = {};
        for (const [key, part] of Object.entries(recipe.frame.parts)) {
          validateName(key);
          const partFile = join(out, `${name}.${key}.png`);
          const url = storyUrl(base, part, theme);
          await shoot(url, part.viewport, part, partFile, theme, part.deviceScaleFactor ?? part.scale ?? effectiveScale);
          parts[key] = pathToFileURL(partFile).href;
          urls.push(url);
        }
        const page = pathToFileURL(resolve(cwd, recipe.frame.page));
        page.search = new URLSearchParams(parts).toString();
        await shoot(page.href, recipe.frame.viewport, { clip: '$.box($.one("#frame"))' }, file, theme, effectiveScale);
      } else {
        const url = storyUrl(base, recipe, theme);
        await shoot(url, recipe.viewport ?? [1440, 810], recipe, file, theme, effectiveScale);
        urls.push(url);
      }
      raws.push(await readFile(file));
    }

    if (signal?.aborted) throw toAbortError(signal);
    return exportStill(raws, name, recipe, { urls, scale: effectiveScale, themes, ...extensionSource(recipe) });
  }

  /** Stacks the raw screenshots and writes `<name>.webp` (or `.png`) with its colour profile. */
  async function exportStill(raws, name, recipe, source) {
    const { quality } = recipe;
    const format = recipe.format ?? recipe.output?.format ?? 'webp';
    if (quality !== undefined && (format !== 'webp' || !Number.isInteger(quality) || quality < 1 || quality > 100))
      throw Error('quality is a whole number from 1 to 100, for a WebP still');
    const png = join(out, `${name}.png`);
    await stack(raws, png);
    let pngBytes = await readFile(png);
    const pngMeta = await sharp(pngBytes).metadata();

    if (format === 'png') {
      if (!pngMeta.icc) {
        pngBytes = await sharp(pngBytes).withIccProfile('p3').png().toBuffer();
        await writeFile(png, pngBytes);
      }
      const { width, height } = await sharp(pngBytes).metadata();
      return { file: png, width, height, source: { ...source, format: 'png', kind: 'browser' } };
    }

    const file = join(out, `${name}.webp`);
    const webpPipeline = sharp(pngBytes);
    const webpBytes = await (pngMeta.icc ? webpPipeline.keepIccProfile() : webpPipeline.withIccProfile('p3'))
      .webp(quality === undefined ? { lossless: true } : { quality })
      .toBuffer();
    await writeFile(file, webpBytes);
    const { width, height } = await sharp(webpBytes).metadata();
    return { file, width, height, source: { ...source, kind: 'browser' } };
  }

  /** Which extension the capture ran, so a still can be traced to a version. */
  function extensionSource(recipe) {
    const extension = extensions.get(recipe.extension);
    return extension ? { extension: { ...(extension.id ? { id: extension.id } : {}), version: extension.version } } : {};
  }

  /** One visit, several stills: each shot continues from the page the one before it left. */
  async function captureShots(name, recipe, base) {
    shotNames(recipe, name);
    for (const key of ['clip', 'steps', 'frame'])
      if (recipe[key] !== undefined) throw Error(`A recipe with shots gives ${key} per shot, not on the recipe`);
    if ((recipe.themes?.length ?? 1) > 1) throw Error('A recipe with shots needs one theme');
    const theme = recipe.themes?.[0] ?? 'dark';
    const effectiveScale = recipe.deviceScaleFactor ?? recipe.scale ?? scale;
    const viewport = recipe.viewport ?? [1440, 810];
    const { shots, ...shared } = recipe;
    const outputs = [];
    const page = await open(storyUrl(base, recipe, theme), viewport, recipe, theme, effectiveScale);
    try {
      for (const { name: shot, ...own } of shots) {
        const file = join(out, `${name}-${shot}.${theme}.png`);
        try {
          await still(page, viewport, { ...shared, ...own }, file, effectiveScale);
          const source = { urls: [page.url()], scale: effectiveScale, themes: [theme], ...extensionSource(recipe) };
          const output = await exportStill([await readFile(file)], `${name}-${shot}`, recipe, source);
          await rm(file);
          if (output.source.format !== 'png') await rm(join(out, `${name}-${shot}.png`));
          outputs.push(output);
        } catch (error) {
          if (signal?.aborted) throw error;
          throw Error(`${name}, shot ${shot}: ${error.message}`, { cause: error });
        }
      }
    } finally {
      await closeActiveContext();
    }
    return { ...outputs[0], outputs };
  }

  async function close() {
    if (signal) {
      signal.removeEventListener('abort', onSignalAbort);
    }
    await closeActiveContext();
    if (browser) {
      const activeBrowser = browser;
      browser = null;
      await activeBrowser.close().catch(() => {});
    }
    for (const extension of extensions.values()) await extension.dispose();
    extensions.clear();
  }

  return { capture, close };
}

export async function captureBrowserRecipe({ name, recipe, base, ...options }) {
  const capture = await createBrowserCapture(options);
  try {
    return await capture.capture(name, recipe, base);
  } finally {
    await capture.close();
  }
}
