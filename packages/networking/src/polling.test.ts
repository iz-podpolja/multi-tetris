import http, { type Server } from 'node:http';
import { Effect, Option, Stream } from 'effect';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createNetworkingServer, type NetworkingServerEvent } from './server';
import {
  bundleBrowserHarness,
  closeServer,
  createAndConnect,
  createHostServer,
  harnessClose,
  harnessEvents,
  harnessJoin,
  harnessLeave,
  harnessSend,
  launchBrowser,
  listen,
  openHarness,
  removeDir,
  waitForHarnessEvent,
  waitForHarnessEventCount,
  waitForRoster,
} from './testing/harness';

function waitForServerMessages(
  events: Stream.Stream<NetworkingServerEvent>,
  count: number,
  timeout: `${number} millis` | `${number} seconds` = '5 seconds',
): Promise<Array<Extract<NetworkingServerEvent, { _tag: 'MessageReceived' }>>> {
  return Effect.runPromise(
    events.pipe(
      Stream.filter((event) => event._tag === 'MessageReceived'),
      Stream.take(count),
      Stream.runCollect,
      Effect.timeout(timeout),
      Effect.map((chunk) => [...chunk]),
    ),
  );
}

function waitForServerEvent(
  events: Stream.Stream<NetworkingServerEvent>,
  tag: NetworkingServerEvent['_tag'],
  timeout: `${number} millis` | `${number} seconds` = '5 seconds',
): Promise<NetworkingServerEvent> {
  return Effect.runPromise(
    events.pipe(
      Stream.filter((event) => event._tag === tag),
      Stream.runHead,
      Effect.timeout(timeout),
      Effect.map(Option.getOrThrow),
    ),
  );
}

async function blockWebSocket(page: Page): Promise<void> {
  await page.routeWebSocket(/.*/, (ws) => {
    void ws.close();
  });
}

async function hangWebSocket(page: Page): Promise<void> {
  await page.routeWebSocket(/.*/, () => {
    // Leave the socket mocked and silent so it never becomes a live Connection.
  });
}

function eventDump(events: ReadonlyArray<unknown>): string {
  return JSON.stringify(events);
}

describe('Long-polling fallback', () => {
  const servers: Array<Server> = [];
  const pages: Array<Page> = [];
  let harnessDir = '';
  let harnessSource = '';
  let browser: Browser;

  beforeAll(async () => {
    const bundled = await bundleBrowserHarness();
    harnessDir = bundled.dir;
    harnessSource = bundled.source;
    browser = await launchBrowser();
  });

  afterEach(async () => {
    await Promise.all(pages.splice(0).map((page) => page.close()));
    await Promise.all(servers.splice(0).map((server) => closeServer(server)));
  });

  afterAll(async () => {
    await browser.close();
    await removeDir(harnessDir);
  });

  async function startAttachedServer(
    authorizeJoin: (connectionId: string, roomId: string) => boolean = () => true,
    path?: string,
    timers?: Record<string, number>,
    limits?: { readonly messageBytes?: number; readonly queueBytes?: number },
  ): Promise<{
    readonly port: number;
    readonly origin: string;
    readonly networking: ReturnType<typeof createNetworkingServer>;
    readonly page: Page;
  }> {
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      path,
      authorizeJoin,
      timers,
      limits,
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    return { port, origin, networking, page };
  }

  async function openPollingClient(
    origin: string,
    extra: { readonly path?: string; readonly sendCookies?: boolean } = {},
  ): Promise<{ readonly page: Page; readonly connectionId: string }> {
    const page = await openHarness(browser, origin);
    pages.push(page);
    await blockWebSocket(page);
    const connectionId = await createAndConnect(page, origin, extra);
    return { page, connectionId };
  }

  it('connects over long-polling when WebSocket is blocked from outside the package', async () => {
    const { origin, networking, page } = await startAttachedServer();
    await blockWebSocket(page);

    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');
    const connectionId = await createAndConnect(page, origin);
    const serverEvent = await opened;
    const clientEvent = await waitForHarnessEvent(page, 'Connected');

    expect(clientEvent.connectionId).toBe(connectionId);
    expect(serverEvent).toMatchObject({
      _tag: 'ConnectionOpened',
      connectionId,
    });

    await Effect.runPromise(networking.stop());
  }, 15_000);

  it('falls back to long-polling if WebSocket is not open after 5 seconds', async () => {
    const { origin, networking, page } = await startAttachedServer();
    await hangWebSocket(page);
    const started = Date.now();
    const connectionId = await createAndConnect(page, origin, { timeoutMs: 10_000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);
    expect(connectionId).toEqual(expect.any(String));
    await waitForHarnessEvent(page, 'Connected', 10_000);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('keeps polling for the life of a fallen-back Connection and tries WebSocket first on the next one', async () => {
    const { origin, networking, page } = await startAttachedServer();
    await blockWebSocket(page);
    const pollingRequests: Array<string> = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/networking')) {
        pollingRequests.push(request.url());
      }
    });

    const connectionId = await createAndConnect(page, origin);
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [connectionId]);
    const postsAfterJoin = pollingRequests.length;
    expect(postsAfterJoin).toBeGreaterThan(0);

    const received = waitForServerMessages(networking.events, 1);
    expect(await harnessSend(page, [1, 2, 3])).toEqual({ ok: true });
    expect(Array.from((await received)[0]?.bytes ?? [])).toEqual([1, 2, 3]);
    expect(pollingRequests.length).toBeGreaterThan(postsAfterJoin);

    const later = await openHarness(browser, origin);
    pages.push(later);
    const laterSocket = later.waitForEvent('websocket');
    await createAndConnect(later, origin);
    expect((await laterSocket).url()).toContain('/networking');

    await harnessClose(page);
    await harnessClose(later);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('matches WebSocket Room and message behavior over long-polling', async () => {
    const joins: Array<{ connectionId: string; roomId: string }> = [];
    const { origin, networking, page } = await startAttachedServer((connectionId, roomId) => {
      joins.push({ connectionId, roomId });
      return roomId !== 'secret';
    });
    await blockWebSocket(page);
    const firstId = await createAndConnect(page, origin);

    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    expect(joins).toEqual([{ connectionId: firstId, roomId: 'game-1' }]);
    await waitForRoster(page, 'game-1', [firstId]);

    expect(await harnessJoin(page, 'secret')).toEqual({ ok: false, tag: 'JoinRefusedError' });
    expect(
      (await harnessEvents(page)).filter((event) => event._tag === 'RosterChanged' && event.roomId === 'secret'),
    ).toEqual([]);

    const second = await openPollingClient(origin);
    expect(await harnessJoin(second.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [firstId, second.connectionId]);
    await waitForRoster(second.page, 'game-1', [firstId, second.connectionId]);

    expect(await harnessJoin(page, 'beta')).toEqual({ ok: true });
    expect(await harnessLeave(page, 'beta')).toEqual({ ok: true });

    const fromClient = waitForServerMessages(networking.events, 3);
    expect(await harnessSend(page, [1, 0, 255])).toEqual({ ok: true });
    expect(await harnessSend(page, [2, 3])).toEqual({ ok: true });
    expect(await harnessSend(page, [4])).toEqual({ ok: true });
    expect((await fromClient).map((event) => Array.from(event.bytes))).toEqual([[1, 0, 255], [2, 3], [4]]);

    await Effect.runPromise(networking.send(firstId, new Uint8Array([4, 5])));
    const unicast = await waitForHarnessEvent(page, 'MessageReceived');
    expect(unicast.bytes).toEqual([4, 5]);
    expect((await harnessEvents(second.page)).some((event) => event._tag === 'MessageReceived')).toBe(false);

    await Effect.runPromise(networking.broadcast('game-1', new Uint8Array([6, 7])));
    await waitForHarnessEventCount(page, 'MessageReceived', 2);
    const broadcast = await waitForHarnessEvent(second.page, 'MessageReceived');
    expect(broadcast.bytes).toEqual([6, 7]);

    await Effect.runPromise(networking.send(firstId, new Uint8Array([10, 11])));
    await Effect.runPromise(networking.send(firstId, new Uint8Array([12])));
    const ordered = await waitForHarnessEventCount(page, 'MessageReceived', 4);
    expect(ordered.map((event) => event.bytes)).toEqual([[4, 5], [6, 7], [10, 11], [12]]);

    await harnessClose(page);
    await harnessClose(second.page);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('uses POST for every polling request and sends CORS headers only for accepted Origins', async () => {
    const { origin, networking } = await startAttachedServer();
    const uiServer = createHostServer(harnessSource);
    servers.push(uiServer);
    const uiPort = await listen(uiServer);
    const uiOrigin = `http://127.0.0.1:${uiPort}`;
    const page = await openHarness(browser, uiOrigin);
    pages.push(page);
    await blockWebSocket(page);

    const methods = new Set<string>();
    const cors: Array<string | undefined> = [];
    page.on('request', (request) => {
      if (request.url().startsWith(`${origin}/networking`)) {
        methods.add(request.method());
      }
    });
    page.on('response', (response) => {
      if (response.url().startsWith(`${origin}/networking`)) {
        cors.push(response.headers()['access-control-allow-origin']);
      }
    });

    const connectionId = await createAndConnect(page, origin);
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [connectionId]);
    expect([...methods]).toEqual(['POST']);
    expect(cors.length).toBeGreaterThan(0);
    expect(cors.every((value) => value === uiOrigin)).toBe(true);

    await Effect.runPromise(networking.send(connectionId, new Uint8Array([8, 8])));
    const pushed = await waitForHarnessEvent(page, 'MessageReceived');
    expect(pushed.bytes).toEqual([8, 8]);
    expect(cors.every((value) => value === uiOrigin)).toBe(true);

    const refused = await fetch(`${origin}/networking`, {
      method: 'POST',
      headers: { origin: 'http://localhost:9' },
    });
    expect(refused.status).toBe(403);
    expect(refused.headers.get('access-control-allow-origin')).toBeNull();

    const get = await fetch(`${origin}/networking`, { method: 'GET', headers: { origin: uiOrigin } });
    expect(get.status).toBe(405);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('refuses polling requests without the Connection secret and never exposes that secret', async () => {
    const logs: Array<string> = [];
    const capture = (...args: Array<unknown>): void => {
      logs.push(args.map((arg) => String(arg)).join(' '));
    };
    const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    console.log = capture;
    console.info = capture;
    console.warn = capture;
    console.error = capture;

    try {
      const { origin, networking, page } = await startAttachedServer();
      await blockWebSocket(page);
      let secret = '';
      await page.route(`${origin}/networking`, async (route) => {
        if (route.request().method() !== 'POST' || new URL(route.request().url()).pathname !== '/networking') {
          await route.continue();
          return;
        }
        const response = await route.fetch();
        const body = (await response.json()) as { secret?: string };
        if (typeof body.secret === 'string') {
          secret = body.secret;
        }
        await route.fulfill({ response });
      });

      const connectionId = await createAndConnect(page, origin);
      expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
      await waitForRoster(page, 'game-1', [connectionId]);
      expect(secret).not.toBe('');

      const missing = await fetch(`${origin}/networking/poll`, {
        method: 'POST',
        headers: {
          origin,
          'content-type': 'application/octet-stream',
          'x-networking-connection-id': connectionId,
        },
        body: new Uint8Array(),
      });
      expect(missing.status).toBe(403);

      const wrong = await fetch(`${origin}/networking/send`, {
        method: 'POST',
        headers: {
          origin,
          'content-type': 'application/octet-stream',
          'x-networking-connection-id': connectionId,
          'x-networking-connection-secret': 'not-the-secret',
        },
        body: new Uint8Array(),
      });
      expect(wrong.status).toBe(403);

      const clientEvents = await harnessEvents(page);
      expect(eventDump(clientEvents)).not.toContain(secret);
      expect(eventDump(clientEvents)).not.toContain('secret');
      const roster = clientEvents.find((event) => event._tag === 'RosterChanged');
      expect(roster?.connectionIds).toEqual([connectionId]);
      expect(logs.join('\n')).not.toContain(secret);

      await harnessClose(page);
      await Effect.runPromise(networking.stop());
    } finally {
      console.log = original.log;
      console.info = original.info;
      console.warn = original.warn;
      console.error = original.error;
    }
  }, 20_000);

  it('numbers client poll batches instead of sending seq 0 every time', async () => {
    const timers = { pollHoldMs: 80, disconnectLimitMs: 200 };
    const { origin, networking, page } = await startAttachedServer(() => true, undefined, timers);
    await blockWebSocket(page);
    const pollSeqs: Array<number> = [];
    page.on('request', (request) => {
      if (request.method() !== 'POST' || !request.url().endsWith('/networking/poll')) {
        return;
      }
      const body = request.postDataBuffer();
      if (body === null || body.byteLength < 4) {
        return;
      }
      pollSeqs.push(body.readUInt32BE(0));
    });

    await createAndConnect(page, origin, { timers });
    await expect.poll(() => pollSeqs.length, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
    expect(pollSeqs.every((seq) => seq > 0)).toBe(true);
    expect(pollSeqs[1]).toBe((pollSeqs[0] ?? 0) + 1);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 15_000);

  it('fails a hung first polling connect with ConnectError and does not retry', async () => {
    const { origin, networking, page } = await startAttachedServer();
    await blockWebSocket(page);
    await page.route(`${origin}/networking`, () => {
      // Leave the opening POST unanswered so the first connect cannot finish.
    });

    await page.evaluate(
      ({ url, timers }) => {
        (
          globalThis as unknown as {
            harness: { create: (options: { url: string; timers?: Record<string, number> }) => void };
          }
        ).harness.create({ url, timers });
      },
      { url: origin, timers: { websocketWaitMs: 40 } },
    );
    const started = Date.now();
    const result = await page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { connect: () => Promise<{ ok: boolean; tag?: string }> };
        }
      ).harness.connect(),
    );
    expect(result).toEqual({ ok: false, tag: 'ConnectError', reason: 'failed' });
    expect(Date.now() - started).toBeLessThan(8_000);

    const opened = waitForServerEvent(networking.events, 'ConnectionOpened', '400 millis');
    await expect(opened).rejects.toThrow();

    await Effect.runPromise(networking.stop());
  }, 15_000);

  it('loses and duplicates nothing when a polling request is broken', async () => {
    const { origin, networking, page } = await startAttachedServer();
    await blockWebSocket(page);
    const connectionId = await createAndConnect(page, origin);

    let broken = false;
    await page.route(`${origin}/networking/send`, async (route) => {
      if (!broken) {
        broken = true;
        await route.abort();
        return;
      }
      await route.continue();
    });

    const received = waitForServerMessages(networking.events, 1);
    expect(await harnessSend(page, [9, 8, 7])).toEqual({ ok: true });
    const messages = await received;
    expect(messages).toHaveLength(1);
    expect(Array.from(messages[0]?.bytes ?? [])).toEqual([9, 8, 7]);

    await page.unroute(`${origin}/networking/send`);
    let pollBroken = false;
    await page.route(`${origin}/networking/poll`, async (route) => {
      if (!pollBroken) {
        pollBroken = true;
        await route.abort();
        return;
      }
      await route.continue();
    });
    await Effect.runPromise(networking.send(connectionId, new Uint8Array([3, 3, 3])));
    const delivered = await waitForHarnessEvent(page, 'MessageReceived');
    expect(delivered.bytes).toEqual([3, 3, 3]);
    expect((await harnessEvents(page)).filter((event) => event._tag === 'MessageReceived')).toHaveLength(1);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('sends no cookies by default and sends them when sendCookies is on', async () => {
    const { origin, networking, page } = await startAttachedServer();
    await page.context().addCookies([{ name: 'sid', value: 'abc', url: origin }]);
    await blockWebSocket(page);

    const cookies: Array<string | undefined> = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/networking')) {
        void request.allHeaders().then((headers) => {
          cookies.push(headers['cookie']);
        });
      }
    });
    await createAndConnect(page, origin);
    await expect.poll(() => cookies.length).toBeGreaterThan(0);
    expect(cookies.every((value) => value === undefined)).toBe(true);
    await harnessClose(page);

    const withCookies = await openHarness(browser, origin);
    pages.push(withCookies);
    await withCookies.context().addCookies([{ name: 'sid', value: 'abc', url: origin }]);
    await blockWebSocket(withCookies);
    const sent: Array<string | undefined> = [];
    withCookies.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/networking')) {
        void request.allHeaders().then((headers) => {
          sent.push(headers['cookie']);
        });
      }
    });
    await createAndConnect(withCookies, origin, { sendCookies: true });
    await expect.poll(() => sent.some((value) => value?.includes('sid=abc'))).toBe(true);

    await harnessClose(withCookies);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('uses a path override for long-polling on both the client and the server', async () => {
    const { origin, networking, page } = await startAttachedServer(() => true, '/custom-net');
    await blockWebSocket(page);
    const posts: Array<string> = [];
    page.on('request', (request) => {
      if (request.method() === 'POST') {
        posts.push(new URL(request.url()).pathname);
      }
    });
    const connectionId = await createAndConnect(page, origin, { path: '/custom-net' });
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [connectionId]);
    expect(posts.some((pathname) => pathname === '/custom-net' || pathname.startsWith('/custom-net/'))).toBe(true);
    expect(posts.some((pathname) => pathname.startsWith('/networking'))).toBe(false);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('lets a WebSocket Connection and a polling Connection share a Room', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const websocketId = await createAndConnect(page, origin);
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [websocketId]);

    const polling = await openPollingClient(origin);
    expect(await harnessJoin(polling.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [websocketId, polling.connectionId]);
    await waitForRoster(polling.page, 'game-1', [websocketId, polling.connectionId]);

    await Effect.runPromise(networking.broadcast('game-1', new Uint8Array([1, 2])));
    expect((await waitForHarnessEvent(page, 'MessageReceived')).bytes).toEqual([1, 2]);
    expect((await waitForHarnessEvent(polling.page, 'MessageReceived')).bytes).toEqual([1, 2]);

    await harnessClose(page);
    await harnessClose(polling.page);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('keeps the polling Connection when the abandoned WebSocket later closes', async () => {
    const { origin, networking, page } = await startAttachedServer();
    let hung: { close: () => Promise<void> | void } | undefined;
    await page.routeWebSocket(/.*/, (ws) => {
      hung = ws;
    });

    const connectionId = await createAndConnect(page, origin, { timeoutMs: 10_000 });
    expect(hung).toBeDefined();
    await hung?.close();
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });

    expect((await harnessEvents(page)).some((event) => event._tag === 'Disconnected')).toBe(false);
    const received = waitForServerMessages(networking.events, 1);
    expect(await harnessSend(page, [1, 2, 3])).toEqual({ ok: true });
    expect(Array.from((await received)[0]?.bytes ?? [])).toEqual([1, 2, 3]);
    expect(connectionId).toEqual(expect.any(String));

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('holds the next poll after the previous poll is aborted', async () => {
    const { origin, networking } = await startAttachedServer(() => true, undefined, { pollHoldMs: 200 });
    const opened = await fetch(`${origin}/networking`, {
      method: 'POST',
      headers: { origin },
    });
    const body = (await opened.json()) as { connectionId: string; secret: string };
    const headers = {
      origin,
      'content-type': 'application/octet-stream',
      'x-networking-connection-id': body.connectionId,
      'x-networking-connection-secret': body.secret,
    };
    const emptyPoll = Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    await new Promise<void>((resolve, reject) => {
      const request = http.request(
        `${origin}/networking/poll`,
        {
          method: 'POST',
          headers: { ...headers, 'content-length': String(emptyPoll.byteLength) },
        },
        () => undefined,
      );
      request.on('error', () => undefined);
      request.end(emptyPoll, () => {
        setTimeout(() => {
          request.destroy();
          resolve();
        }, 50);
      });
      request.on('error', reject);
    });

    const secondPoll = await fetch(`${origin}/networking/poll`, {
      method: 'POST',
      headers,
      body: new Uint8Array([0, 0, 0, 2, 0, 0, 0, 0, 0, 0]),
    });
    expect(secondPoll.status).toBeGreaterThanOrEqual(200);
    expect(secondPoll.status).toBeLessThan(300);

    const health = await fetch(`${origin}/health`);
    expect(await health.text()).toBe('ok');
    await Effect.runPromise(networking.stop());
  });

  it('closes the server Connection when close runs while polling is still opening', async () => {
    const { origin, networking, page } = await startAttachedServer(() => true, undefined, {
      pollHoldMs: 400,
      disconnectLimitMs: 800,
    });
    await blockWebSocket(page);
    let releaseOpen: (() => void) | undefined;
    const openHeld = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    await page.route(`${origin}/networking`, async (route) => {
      if (route.request().method() !== 'POST' || new URL(route.request().url()).pathname !== '/networking') {
        await route.continue();
        return;
      }
      await openHeld;
      await route.continue();
    });
    await page.evaluate((url) => {
      (
        globalThis as unknown as {
          harness: { create: (options: { url: string }) => void };
        }
      ).harness.create({ url });
    }, origin);

    const connecting = page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { connect: () => Promise<{ ok: boolean; tag?: string; reason?: string }> };
        }
      ).harness.connect(),
    );
    await page.waitForRequest(
      (request) => request.method() === 'POST' && new URL(request.url()).pathname === '/networking',
    );
    await harnessClose(page);
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');
    releaseOpen?.();
    const openedEvent = await opened;
    const result = await connecting;
    const closed = await waitForServerEvent(networking.events, 'ConnectionClosed', '500 millis');

    expect(result).toEqual({ ok: false, tag: 'ConnectError', reason: 'closed' });
    expect((await harnessEvents(page)).some((event) => event._tag === 'Connected')).toBe(false);
    expect(closed).toMatchObject({
      _tag: 'ConnectionClosed',
      connectionId: openedEvent._tag === 'ConnectionOpened' ? openedEvent.connectionId : '',
    });

    await Effect.runPromise(networking.stop());
  }, 15_000);

  it('delivers a burst of polling messages whose combined size exceeds the queue limit', async () => {
    const { origin, networking, page } = await startAttachedServer(
      () => true,
      undefined,
      { websocketWaitMs: 40 },
      { messageBytes: 512, queueBytes: 1024 },
    );
    await blockWebSocket(page);
    await createAndConnect(page, origin, {
      timers: { websocketWaitMs: 40 },
      limits: { messageBytes: 512, queueBytes: 1024 },
    });

    let releaseSend: (() => void) | undefined;
    const sendHeld = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    await page.route('**/networking/send', async (route) => {
      await sendHeld;
      await route.continue();
    });

    const received = waitForServerMessages(networking.events, 3);
    const sending = page.evaluate(() => {
      const harness = (
        globalThis as unknown as {
          harness: { sendFilled: (length: number) => Promise<{ ok: boolean; tag?: string }> };
        }
      ).harness;
      return Promise.all([harness.sendFilled(400), harness.sendFilled(400), harness.sendFilled(400)]);
    });
    await page.waitForRequest(
      (request) => request.method() === 'POST' && new URL(request.url()).pathname === '/networking/send',
    );
    releaseSend?.();
    expect(await sending).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect((await received).map((message) => message.bytes.byteLength)).toEqual([400, 400, 400]);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('refuses a polling Origin before a Connection exists', async () => {
    const { port, networking } = await startAttachedServer();
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened', '400 millis');
    const missing = await fetch(`http://127.0.0.1:${port}/networking`, { method: 'POST' });
    expect(missing.status).toBe(403);
    await expect(opened).rejects.toThrow();
    await Effect.runPromise(networking.stop());
  });
});
