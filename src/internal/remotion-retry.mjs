import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Remotion 4 opens each render's page with its own copy of Puppeteer. Under heavy machine load that page can load
 * while its navigation response goes unrecorded, and Remotion then fails the whole call with `Visited "<url>" but got
 * no response.` (gotoPageOrThrow, @remotion/renderer 4.0.545). It retries the same navigation itself on ECONNRESET
 * and 5xx, but not on this. Drop this once Remotion retries a missing response itself.
 */
const NO_RESPONSE = /^Visited ".*" but got no response\.$/;

export const isMissingNavigationResponse = error => NO_RESPONSE.test(error?.message ?? '');

/**
 * Remotion takes a port number, not "any free port of the system's": the port is chosen before Remotion binds it, and
 * another process, or a Remotion server still closing, can hold it by then. Remotion then fails the call with this
 * message (getDesiredPort), which carries no error code. Without a port it searches 3000-3100, where parallel renders meet.
 */
const PORT_TAKEN = /^You specified port \d+ to be used for the HTTP server, but it is not available\./;

export const isPortTaken = error => PORT_TAKEN.test(error?.message ?? '');

/**
 * Run a Remotion call (`selectComposition`, `renderStill`, `renderMedia`) and run it again, `attempts` times in
 * all, when Remotion reports no navigation response or, given `freshPort`, a port that was taken first. Every attempt
 * takes its own port from `freshPort` just before it starts (Remotion tears its server down without waiting, so an
 * earlier call's port may still be bound). Before a retry it closes the tabs the failed attempt opened in
 * `options.puppeteerInstance` (Remotion closes a page only once its navigation succeeded). Nothing runs after `signal`
 * aborts: `throwIfAborted` is called before every attempt and after every pause.
 */
export async function runRemotion(call, options, { attempts = 3, delayMs = 500, signal, throwIfAborted = () => signal?.throwIfAborted(), freshPort, onRetry } = {}) {
  const browser = options.puppeteerInstance;
  // An abort closes the browser, and a closed browser's own error would hide the abort
  const openTabs = () => browser.pages().catch(error => { throwIfAborted(); throw error; });
  for (let attempt = 1; ; attempt++) {
    throwIfAborted();
    const before = browser ? new Set(await openTabs()) : null;
    const port = await freshPort?.();
    throwIfAborted();
    try {
      return await call(port === undefined ? options : { ...options, port });
    } catch (error) {
      throwIfAborted(); // whatever the call failed with, retryable or not: an abort closes its browser
      if (attempt >= attempts || !(isMissingNavigationResponse(error) || (freshPort && isPortTaken(error)))) throw error;
      if (before) for (const page of await openTabs()) if (!before.has(page)) await page.close().catch(() => {});
      throwIfAborted();
      onRetry?.(error, attempt);
      await sleep(delayMs * attempt, undefined, { signal }).catch(() => {});
    }
  }
}
