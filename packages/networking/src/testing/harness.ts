import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';
import { build } from 'vite';

const packageRoot = resolve(import.meta.dirname, '../..');

export function listen(server: Server, host = '127.0.0.1'): Promise<number> {
  return new Promise((resolvePort, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('expected TCP address'));
        return;
      }
      resolvePort(address.port);
    });
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolveClose();
    });
  });
}

export async function bundleBrowserHarness(): Promise<{ readonly dir: string; readonly source: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'networking-harness-'));
  await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: true,
      emptyOutDir: true,
      outDir: dir,
      lib: {
        entry: resolve(packageRoot, 'src/testing/browser-harness.ts'),
        formats: ['es'],
        fileName: () => 'harness.js',
      },
    },
  });
  return { dir, source: await readFile(join(dir, 'harness.js'), 'utf8') };
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

export function serveHarness(harnessSource: string) {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const pathname = req.url?.split('?')[0];
    if (pathname === '/harness') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><script type="module" src="/harness.js"></script></body></html>');
      return true;
    }
    if (pathname === '/harness.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(harnessSource);
      return true;
    }
    return false;
  };
}

export function createHostServer(
  harnessSource: string,
  extra?: (req: IncomingMessage, res: ServerResponse) => boolean,
): Server {
  const serve = serveHarness(harnessSource);
  return createServer((req, res) => {
    if (serve(req, res)) {
      return;
    }
    if (extra?.(req, res)) {
      return;
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end('no');
  });
}

export async function launchBrowser(): Promise<Browser> {
  return chromium.launch({ headless: true });
}

export async function openHarness(browser: Browser, origin: string): Promise<Page> {
  const page = await browser.newPage();
  await page.goto(`${origin}/harness`);
  await page.waitForFunction(() => 'harness' in globalThis);
  return page;
}

export type HarnessEvent = {
  readonly _tag: string;
  readonly connectionId?: string;
  readonly roomId?: string;
  readonly connectionIds?: ReadonlyArray<string>;
  readonly bytes?: ReadonlyArray<number>;
};

export async function waitForHarnessEvent(
  page: Page,
  tag: string,
  timeoutMs = 5_000,
  roomId?: string,
  connectionId?: string,
): Promise<HarnessEvent> {
  await page.waitForFunction(
    ({ expected, expectedRoomId, expectedConnectionId }) => {
      const harness = (
        globalThis as {
          harness?: { events: Array<{ _tag?: string; roomId?: string; connectionId?: string }> };
        }
      ).harness;
      return (
        harness?.events.some(
          (event) =>
            event._tag === expected &&
            (expectedRoomId === undefined || event.roomId === expectedRoomId) &&
            (expectedConnectionId === undefined || event.connectionId === expectedConnectionId),
        ) ?? false
      );
    },
    { expected: tag, expectedRoomId: roomId, expectedConnectionId: connectionId },
    { timeout: timeoutMs },
  );
  const event = await page.evaluate(
    ({ expected, expectedRoomId, expectedConnectionId }) => {
      const harness = (
        globalThis as {
          harness?: {
            events: Array<{
              _tag: string;
              connectionId?: string;
              roomId?: string;
              connectionIds?: ReadonlyArray<string>;
              bytes?: ReadonlyArray<number>;
            }>;
          };
        }
      ).harness;
      return harness?.events.find(
        (item) =>
          item._tag === expected &&
          (expectedRoomId === undefined || item.roomId === expectedRoomId) &&
          (expectedConnectionId === undefined || item.connectionId === expectedConnectionId),
      );
    },
    { expected: tag, expectedRoomId: roomId, expectedConnectionId: connectionId },
  );
  if (event === undefined) {
    throw new Error(`missing harness event ${tag}`);
  }
  return event;
}

export async function harnessEvents(page: Page): Promise<Array<HarnessEvent>> {
  return page.evaluate(() => {
    const harness = (globalThis as { harness?: { events: Array<HarnessEvent> } }).harness;
    return harness?.events ?? [];
  });
}

export async function waitForHarnessEventCount(
  page: Page,
  tag: string,
  count: number,
  timeoutMs = 5_000,
): Promise<Array<HarnessEvent>> {
  await page.waitForFunction(
    ({ expected, expectedCount }) => {
      const harness = (globalThis as { harness?: { events: Array<{ _tag?: string }> } }).harness;
      return (harness?.events.filter((event) => event._tag === expected).length ?? 0) >= expectedCount;
    },
    { expected: tag, expectedCount: count },
    { timeout: timeoutMs },
  );
  return (await harnessEvents(page)).filter((event) => event._tag === tag);
}

export async function waitForRoster(
  page: Page,
  roomId: string,
  connectionIds: ReadonlyArray<string>,
  timeoutMs = 5_000,
): Promise<HarnessEvent> {
  const expected = [...connectionIds].sort();
  await page.waitForFunction(
    ({ expectedRoomId, expectedIds }) => {
      const harness = (
        globalThis as {
          harness?: { events: Array<{ _tag?: string; roomId?: string; connectionIds?: ReadonlyArray<string> }> };
        }
      ).harness;
      return (
        harness?.events.some((event) => {
          if (event._tag !== 'RosterChanged' || event.roomId !== expectedRoomId || event.connectionIds === undefined) {
            return false;
          }
          const actual = [...event.connectionIds].sort();
          return actual.length === expectedIds.length && actual.every((id, index) => id === expectedIds[index]);
        }) ?? false
      );
    },
    { expectedRoomId: roomId, expectedIds: expected },
    { timeout: timeoutMs },
  );
  const events = await harnessEvents(page);
  const match = events.find((event) => {
    if (event._tag !== 'RosterChanged' || event.roomId !== roomId || event.connectionIds === undefined) {
      return false;
    }
    const actual = [...event.connectionIds].sort();
    return actual.length === expected.length && actual.every((id, index) => id === expected[index]);
  });
  if (match === undefined) {
    throw new Error(`missing roster for ${roomId}`);
  }
  return match;
}

export async function harnessJoin(page: Page, roomId: string): Promise<{ ok: boolean; tag?: string }> {
  return page.evaluate(
    (id) =>
      (
        globalThis as unknown as {
          harness: { join: (roomId: string) => Promise<{ ok: boolean; tag?: string }> };
        }
      ).harness.join(id),
    roomId,
  );
}

export async function harnessLeave(page: Page, roomId: string): Promise<{ ok: boolean; tag?: string }> {
  return page.evaluate(
    (id) =>
      (
        globalThis as unknown as {
          harness: { leave: (roomId: string) => Promise<{ ok: boolean; tag?: string }> };
        }
      ).harness.leave(id),
    roomId,
  );
}

export async function harnessSend(page: Page, bytes: ReadonlyArray<number>): Promise<{ ok: boolean; tag?: string }> {
  return page.evaluate(
    (payload) =>
      (
        globalThis as unknown as {
          harness: { send: (bytes: ReadonlyArray<number>) => Promise<{ ok: boolean; tag?: string }> };
        }
      ).harness.send(payload),
    bytes,
  );
}

export async function harnessSendFilled(page: Page, length: number): Promise<{ ok: boolean; tag?: string }> {
  return page.evaluate(
    (size) =>
      (
        globalThis as unknown as {
          harness: { sendFilled: (length: number) => Promise<{ ok: boolean; tag?: string }> };
        }
      ).harness.sendFilled(size),
    length,
  );
}

export async function harnessSendToPeer(
  page: Page,
  connectionId: string,
  bytes: ReadonlyArray<number>,
): Promise<{ ok: boolean; tag?: string }> {
  return page.evaluate(
    ({ peerId, payload }) =>
      (
        globalThis as unknown as {
          harness: {
            sendToPeer: (connectionId: string, bytes: ReadonlyArray<number>) => Promise<{ ok: boolean; tag?: string }>;
          };
        }
      ).harness.sendToPeer(peerId, payload),
    { peerId: connectionId, payload: bytes },
  );
}

export async function harnessClose(page: Page): Promise<void> {
  await page.evaluate(() =>
    (
      globalThis as unknown as {
        harness: { close: () => Promise<void> };
      }
    ).harness.close(),
  );
}

export type HarnessClientOptions = {
  readonly path?: string;
  readonly sendCookies?: boolean;
  readonly timeoutMs?: number;
  readonly timers?: Record<string, number>;
  readonly limits?: Record<string, number>;
  readonly iceServers?: ReadonlyArray<RTCIceServer>;
};

export async function createAndConnect(page: Page, url: string, extra: HarnessClientOptions = {}): Promise<string> {
  await page.evaluate(
    ({ origin, path, sendCookies, timers, limits, iceServers }) => {
      (
        globalThis as unknown as {
          harness: {
            create: (options: {
              url: string;
              path?: string;
              sendCookies?: boolean;
              timers?: Record<string, number>;
              limits?: Record<string, number>;
              iceServers?: ReadonlyArray<RTCIceServer>;
            }) => void;
          };
        }
      ).harness.create({ url: origin, path, sendCookies, timers, limits, iceServers });
    },
    {
      origin: url,
      path: extra.path,
      sendCookies: extra.sendCookies,
      timers: extra.timers,
      limits: extra.limits,
      iceServers: extra.iceServers ?? [],
    },
  );
  const connected = page.evaluate(() =>
    (
      globalThis as unknown as {
        harness: { connect: () => Promise<{ ok: boolean }> };
      }
    ).harness.connect(),
  );
  const event = await waitForHarnessEvent(page, 'Connected', extra.timeoutMs);
  expectConnect(await connected);
  if (event.connectionId === undefined || event.connectionId === '') {
    throw new Error('missing connection id');
  }
  return event.connectionId;
}

function expectConnect(result: { ok: boolean }): void {
  if (!result.ok) {
    throw new Error('connect failed');
  }
}
