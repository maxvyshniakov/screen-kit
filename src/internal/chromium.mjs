import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

function candidateExecutablesInDir(baseDir, subdirPrefix, relativePaths, exists = existsSync) {
  if (!baseDir || !exists(baseDir)) return [];
  let entries;
  try {
    entries = readdirSync(baseDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(subdirPrefix))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  } catch {
    return [];
  }
  const found = [];
  for (const dir of entries) {
    for (const rel of relativePaths) {
      const candidate = join(baseDir, dir, rel);
      if (exists(candidate)) found.push(candidate);
    }
  }
  return found;
}

/**
 * Resolve a local Chromium binary cleanly without relying on any sibling repo checkout.
 * Checks explicit overrides, Playwright's configured executable, Playwright browser caches,
 * legacy Chrome for Testing caches, and standard system installations.
 */
export function resolveChromiumExecutable({
  playwrightChromium,
  executablePath,
  env = process.env,
  platform = process.platform,
  home = homedir(),
  exists = existsSync,
  preferChrome = false,
} = {}) {
  const explicit = executablePath ?? env.SCREEN_KIT_CHROMIUM_PATH ?? env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (explicit) {
    const resolved = resolve(explicit);
    if (!exists(resolved)) throw Error(`Configured Chromium executable does not exist: ${resolved}`);
    return resolved;
  }

  if (playwrightChromium && typeof playwrightChromium.executablePath === 'function') {
    try {
      const pwDefault = playwrightChromium.executablePath();
      if (pwDefault && exists(pwDefault)) return pwDefault;
    } catch {
      // Fall through to browser cache and system path discovery.
    }
  }

  const macRelatives = [
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  ];
  const linuxRelatives = [
    'chrome-linux64/chrome',
    'chrome-linux/chrome',
    'chrome',
  ];
  const winRelatives = [
    'chrome-win64/chrome.exe',
    'chrome-win/chrome.exe',
    'chrome.exe',
  ];
  const relatives = platform === 'darwin' ? macRelatives : platform === 'win32' ? winRelatives : linuxRelatives;

  const pwCacheDir = env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0'
    ? resolve(env.PLAYWRIGHT_BROWSERS_PATH)
    : platform === 'darwin'
      ? join(home, 'Library', 'Caches', 'ms-playwright')
      : platform === 'win32'
        ? join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'ms-playwright')
        : join(home, '.cache', 'ms-playwright');

  const legacyCacheDir = join(env.AGENT_BROWSER_HOME ?? join(home, '.agent-browser'), 'browsers');

  if (preferChrome && platform === 'linux') {
    for (const chromePath of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']) {
      if (exists(chromePath)) return chromePath;
    }
  }

  for (const candidate of [
    ...candidateExecutablesInDir(pwCacheDir, 'chromium-', relatives, exists),
    ...candidateExecutablesInDir(legacyCacheDir, 'chrome-', relatives, exists),
  ]) {
    if (exists(candidate)) return candidate;
  }

  const systemPaths = platform === 'darwin'
    ? [
        '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ]
    : platform === 'linux'
      ? preferChrome
        ? [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/snap/bin/chromium',
          ]
        : [
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/snap/bin/chromium',
          ]
      : [];

  for (const sysPath of systemPaths) {
    if (exists(sysPath)) return sysPath;
  }

  throw Error(
    'No local Chromium executable found. Run `bunx playwright-core install chromium` or set SCREEN_KIT_CHROMIUM_PATH.'
  );
}
