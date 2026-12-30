import type { Server } from 'node:http';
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
  launchBrowser,
  listen,
  openHarness,
  removeDir,
  waitForHarnessEvent,
  waitForHarnessEventCount,
  waitForRoster,
} from './testing/harness';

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

async function proxyWebSockets(
  page: Page,
  options: { readonly keepServerSideOnClose?: boolean } = {},
): Promise<{ drop: () => void }> {
  const sockets: Array<{ close: () => Promise<void> | void }> = [];
  await page.routeWebSocket(/.*/, (ws) => {
    sockets.push(ws);
    const server = ws.connectToServer();
    if (options.keepServerSideOnClose === true) {
      ws.onClose(() => {
        // Leave the server side open so the old Connection can overlap the new one.
      });
      server.onClose(() => {
        void ws.close();
      });
    }
  });
  return {
    drop: () => {
      const current = sockets.at(-1);
      void current?.close();
    },
  };
}

describe('Reconnect after a drop', () => {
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

  async function startAttachedServer(timers?: Record<string, number>): Promise<{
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
      authorizeJoin: () => true,
      timers,
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    return { origin, networking, page };
  }

  it('reconnects by itself after a drop and gives the client a new Connection id', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const sockets = await proxyWebSockets(page);
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');
    const firstId = await createAndConnect(page, origin);
    await opened;

    sockets.drop();
    await waitForHarnessEvent(page, 'Disconnected');
    const reconnected = await waitForHarnessEventCount(page, 'Connected', 2);
    const secondId = reconnected[1]?.connectionId;
    expect(secondId).toEqual(expect.any(String));
    expect(secondId).not.toBe('');
    expect(secondId).not.toBe(firstId);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('stops reconnecting when the caller closes the client', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const sockets = await proxyWebSockets(page);
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');
    await createAndConnect(page, origin);
    await opened;

    await Effect.runPromise(networking.stop());
    sockets.drop();
    await waitForHarnessEvent(page, 'Disconnected');
    await harnessClose(page);
    await Effect.runPromise(networking.start());

    const openedAgain = waitForServerEvent(networking.events, 'ConnectionOpened', '700 millis');
    await expect(openedAgain).rejects.toThrow();

    await Effect.runPromise(networking.stop());
  });

  it('keeps trying to reconnect until the caller closes the client', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const sockets = await proxyWebSockets(page);
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');
    await createAndConnect(page, origin);
    await opened;

    await Effect.runPromise(networking.stop());
    sockets.drop();
    await waitForHarnessEvent(page, 'Disconnected');

    const refused = waitForServerEvent(networking.events, 'ConnectionOpened', '400 millis');
    await expect(refused).rejects.toThrow();

    const openedAgain = waitForServerEvent(networking.events, 'ConnectionOpened');
    await Effect.runPromise(networking.start());
    await waitForHarnessEventCount(page, 'Connected', 2, 20_000);
    await openedAgain;

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 25_000);

  it('waits a random first delay up to the initial max, then doubles later delays up to the cap', async () => {
    const timers = {
      websocketWaitMs: 40,
      reconnectInitialMaxMs: 80,
      reconnectMaxDelayMs: 240,
      reconnectStableMs: 400,
    };
    const { origin, networking, page } = await startAttachedServer(timers);
    const sockets = await proxyWebSockets(page);
    const attempts: Array<number> = [];
    page.on('websocket', () => {
      attempts.push(Date.now());
    });
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');
    await createAndConnect(page, origin, { timers });
    await opened;
    const firstAttemptCount = attempts.length;

    await Effect.runPromise(networking.stop());
    const droppedAt = Date.now();
    sockets.drop();
    await waitForHarnessEvent(page, 'Disconnected');
    await expect.poll(() => attempts.length, { timeout: 2_000 }).toBeGreaterThan(firstAttemptCount + 2);

    const reconnectAttempts = attempts.slice(firstAttemptCount);
    const firstDelay = (reconnectAttempts[0] ?? droppedAt) - droppedAt;
    expect(firstDelay).toBeGreaterThanOrEqual(0);
    expect(firstDelay).toBeLessThanOrEqual(timers.reconnectInitialMaxMs + 80);

    const laterDelays = reconnectAttempts.slice(1).map((time, index) => time - (reconnectAttempts[index] ?? time));
    expect(laterDelays.some((delay) => delay >= timers.reconnectInitialMaxMs)).toBe(true);
    expect(laterDelays.every((delay) => delay <= timers.reconnectMaxDelayMs + 120)).toBe(true);

    await harnessClose(page);
  }, 15_000);

  it('resets the reconnect delay after a Connection has stayed up for the stable timer', async () => {
    const timers = {
      websocketWaitMs: 40,
      reconnectInitialMaxMs: 40,
      reconnectMaxDelayMs: 320,
      reconnectStableMs: 150,
    };
    const { origin, networking, page } = await startAttachedServer(timers);
    const sockets = await proxyWebSockets(page);
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');
    await createAndConnect(page, origin, { timers });
    await opened;

    await Effect.runPromise(networking.stop());
    sockets.drop();
    await waitForHarnessEvent(page, 'Disconnected');
    await new Promise((resolve) => {
      setTimeout(resolve, 280);
    });

    const attempts: Array<number> = [];
    page.on('websocket', () => {
      attempts.push(Date.now());
    });
    await Effect.runPromise(networking.start());
    await waitForHarnessEventCount(page, 'Connected', 2, 5_000);

    await new Promise((resolve) => {
      setTimeout(resolve, timers.reconnectStableMs + 40);
    });
    const stableDropAt = Date.now();
    sockets.drop();
    await waitForHarnessEventCount(page, 'Connected', 3, 5_000);
    const connectedEvents = await waitForHarnessEventCount(page, 'Connected', 3);
    expect(connectedEvents).toHaveLength(3);
    expect(Date.now() - stableDropAt).toBeLessThanOrEqual(timers.reconnectInitialMaxMs + 200);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 15_000);

  it('rejoins previous Rooms after a reconnect and runs authorizeJoin again', async () => {
    const joins: Array<{ connectionId: string; roomId: string }> = [];
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: (connectionId, roomId) => {
        joins.push({ connectionId, roomId });
        return true;
      },
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    const sockets = await proxyWebSockets(page);
    const firstId = await createAndConnect(page, origin);
    expect(await harnessJoin(page, 'alpha')).toEqual({ ok: true });
    expect(await harnessJoin(page, 'beta')).toEqual({ ok: true });
    await waitForRoster(page, 'alpha', [firstId]);
    await waitForRoster(page, 'beta', [firstId]);

    sockets.drop();
    await waitForHarnessEvent(page, 'Disconnected');
    const connected = await waitForHarnessEventCount(page, 'Connected', 2);
    const secondId = connected[1]?.connectionId ?? '';
    expect(secondId).not.toBe(firstId);
    await waitForRoster(page, 'alpha', [secondId]);
    await waitForRoster(page, 'beta', [secondId]);
    expect(joins).toEqual([
      { connectionId: firstId, roomId: 'alpha' },
      { connectionId: firstId, roomId: 'beta' },
      { connectionId: secondId, roomId: 'alpha' },
      { connectionId: secondId, roomId: 'beta' },
    ]);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('emits RoomRejoinRefused and leaves accepted Rooms in place', async () => {
    const allowed = new Set(['alpha', 'beta']);
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: (_connectionId, roomId) => allowed.has(roomId),
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    const sockets = await proxyWebSockets(page);
    const firstId = await createAndConnect(page, origin);
    expect(await harnessJoin(page, 'alpha')).toEqual({ ok: true });
    expect(await harnessJoin(page, 'beta')).toEqual({ ok: true });
    await waitForRoster(page, 'alpha', [firstId]);

    allowed.delete('beta');
    sockets.drop();
    await waitForHarnessEvent(page, 'Disconnected');
    const refused = await waitForHarnessEvent(page, 'RoomRejoinRefused');
    expect(refused.roomId).toBe('beta');
    const connected = await waitForHarnessEventCount(page, 'Connected', 2);
    const secondId = connected[1]?.connectionId ?? '';
    await waitForRoster(page, 'alpha', [secondId]);
    expect(
      (await harnessEvents(page)).filter((event) => event._tag === 'RosterChanged' && event.roomId === 'beta'),
    ).toEqual([{ _tag: 'RosterChanged', roomId: 'beta', connectionIds: [firstId] }]);

    await Effect.runPromise(networking.broadcast('alpha', new Uint8Array([4, 2])));
    expect((await waitForHarnessEvent(page, 'MessageReceived')).bytes).toEqual([4, 2]);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('does not rejoin a Room the client already left', async () => {
    const joins: Array<string> = [];
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: (_connectionId, roomId) => {
        joins.push(roomId);
        return true;
      },
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    const sockets = await proxyWebSockets(page);
    await createAndConnect(page, origin);
    expect(await harnessJoin(page, 'alpha')).toEqual({ ok: true });
    expect(await harnessJoin(page, 'beta')).toEqual({ ok: true });
    expect(await harnessLeave(page, 'beta')).toEqual({ ok: true });

    sockets.drop();
    await waitForHarnessEventCount(page, 'Connected', 2);
    const secondId = (await waitForHarnessEventCount(page, 'Connected', 2))[1]?.connectionId ?? '';
    await waitForRoster(page, 'alpha', [secondId]);
    expect(joins.filter((roomId) => roomId === 'beta')).toEqual(['beta']);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('asks the server to drop the old Connection and still allows a brief overlap', async () => {
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
    });
    await Effect.runPromise(networking.start());
    const observer = await openHarness(browser, origin);
    pages.push(observer);
    const observerId = await createAndConnect(observer, origin);
    expect(await harnessJoin(observer, 'game-1')).toEqual({ ok: true });

    const page = await openHarness(browser, origin);
    pages.push(page);
    const sockets = await proxyWebSockets(page, { keepServerSideOnClose: true });
    const firstId = await createAndConnect(page, origin);
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(observer, 'game-1', [observerId, firstId]);

    const closed = Effect.runPromise(
      networking.events.pipe(
        Stream.filter((event) => event._tag === 'ConnectionClosed' && event.connectionId === firstId),
        Stream.runHead,
        Effect.timeout('5 seconds'),
        Effect.map(Option.getOrThrow),
      ),
    );
    sockets.drop();
    await waitForHarnessEvent(page, 'Disconnected');
    const connected = await waitForHarnessEventCount(page, 'Connected', 2);
    const secondId = connected[1]?.connectionId ?? '';
    await waitForRoster(observer, 'game-1', [observerId, firstId, secondId]);
    await waitForRoster(observer, 'game-1', [observerId, secondId]);
    expect(await closed).toMatchObject({ _tag: 'ConnectionClosed', connectionId: firstId });

    await harnessClose(page);
    await harnessClose(observer);
    await Effect.runPromise(networking.stop());
  }, 15_000);

  it('does not replay messages sent while the client was away', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const sockets = await proxyWebSockets(page);
    const connectionId = await createAndConnect(page, origin);
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [connectionId]);

    sockets.drop();
    await waitForHarnessEvent(page, 'Disconnected');
    await Effect.runPromise(networking.broadcast('game-1', new Uint8Array([1, 1, 1])));
    await waitForHarnessEventCount(page, 'Connected', 2);
    const secondId = (await waitForHarnessEventCount(page, 'Connected', 2))[1]?.connectionId ?? '';
    await waitForRoster(page, 'game-1', [secondId]);
    expect((await harnessEvents(page)).filter((event) => event._tag === 'MessageReceived')).toEqual([]);

    await Effect.runPromise(networking.broadcast('game-1', new Uint8Array([2, 2, 2])));
    expect((await waitForHarnessEvent(page, 'MessageReceived')).bytes).toEqual([2, 2, 2]);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });
});

describe('Silent Connection detection', () => {
  const servers: Array<Server> = [];
  const pages: Array<Page> = [];
  let harnessDir = '';
  let harnessSource = '';
  let browser: Browser;
  const timers = {
    pingIntervalMs: 40,
    disconnectLimitMs: 150,
    pollHoldMs: 80,
    websocketWaitMs: 40,
    reconnectInitialMaxMs: 20,
    reconnectMaxDelayMs: 40,
    reconnectStableMs: 200,
  };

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

  async function startAttachedServer(): Promise<{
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
      authorizeJoin: () => true,
      timers,
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    return { origin, networking, page };
  }

  it('keeps a live WebSocket Connection up by pinging and answering', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const connectionId = await createAndConnect(page, origin, { timers });
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [connectionId]);

    await new Promise((resolve) => {
      setTimeout(resolve, timers.disconnectLimitMs + 80);
    });
    await Effect.runPromise(networking.send(connectionId, new Uint8Array([7, 7])));
    expect((await waitForHarnessEvent(page, 'MessageReceived')).bytes).toEqual([7, 7]);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('drops a silent WebSocket browser after the disconnect limit', async () => {
    const { origin, networking, page } = await startAttachedServer();
    let silenceClient = false;
    await page.routeWebSocket(/.*/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => {
        if (!silenceClient) {
          server.send(message);
        }
      });
      server.onMessage((message) => {
        ws.send(message);
      });
    });
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');
    await createAndConnect(page, origin, { timers });
    const openedEvent = await opened;
    const closed = waitForServerEvent(networking.events, 'ConnectionClosed');
    silenceClient = true;
    expect(await closed).toMatchObject({
      _tag: 'ConnectionClosed',
      connectionId: openedEvent._tag === 'ConnectionOpened' ? openedEvent.connectionId : '',
    });

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('lets the client give up on a silent WebSocket server and reconnect', async () => {
    const { origin, networking, page } = await startAttachedServer();
    let silenceServer = false;
    await page.routeWebSocket(/.*/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => {
        server.send(message);
      });
      server.onMessage((message) => {
        if (!silenceServer) {
          ws.send(message);
        }
      });
      server.onClose(() => {
        void ws.close();
      });
      ws.onClose(() => {
        void server.close();
      });
    });
    await createAndConnect(page, origin, { timers });
    silenceServer = true;
    await waitForHarnessEvent(page, 'Disconnected');
    silenceServer = false;
    await waitForHarnessEventCount(page, 'Connected', 2);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('treats an open poll as a live Connection while the hold is longer than the disconnect limit', async () => {
    const pollingTimers = {
      ...timers,
      pollHoldMs: 220,
      disconnectLimitMs: 80,
    };
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
      timers: pollingTimers,
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    await page.routeWebSocket(/.*/, (ws) => {
      void ws.close();
    });
    const connectionId = await createAndConnect(page, origin, { timers: pollingTimers });
    await new Promise((resolve) => {
      setTimeout(resolve, pollingTimers.disconnectLimitMs + 40);
    });
    await Effect.runPromise(networking.send(connectionId, new Uint8Array([5, 5])));
    expect((await waitForHarnessEvent(page, 'MessageReceived')).bytes).toEqual([5, 5]);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('drops a polling Connection after the hold ends and the disconnect limit passes with no poll', async () => {
    const pollingTimers = {
      ...timers,
      pollHoldMs: 80,
      disconnectLimitMs: 120,
    };
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
      timers: pollingTimers,
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    await page.routeWebSocket(/.*/, (ws) => {
      void ws.close();
    });
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');
    await createAndConnect(page, origin, { timers: pollingTimers });
    const openedEvent = await opened;
    await page.route(`${origin}/networking/poll`, () => {
      // Hold the browser request without delivering it, so the server sees no open poll after the hold.
    });
    const closed = waitForServerEvent(networking.events, 'ConnectionClosed');
    expect(await closed).toMatchObject({
      _tag: 'ConnectionClosed',
      connectionId: openedEvent._tag === 'ConnectionOpened' ? openedEvent.connectionId : '',
    });

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 10_000);

  it('lets a polling client give up when the server stays silent for hold plus disconnect limit', async () => {
    const pollingTimers = {
      ...timers,
      pollHoldMs: 80,
      disconnectLimitMs: 120,
    };
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
      timers: pollingTimers,
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    await page.routeWebSocket(/.*/, (ws) => {
      void ws.close();
    });
    await createAndConnect(page, origin, { timers: pollingTimers });
    await page.route(`${origin}/networking/poll`, () => {
      // Leave the poll unanswered so the client sees a silent server.
    });
    await waitForHarnessEvent(page, 'Disconnected');
    await page.unroute(`${origin}/networking/poll`);
    await waitForHarnessEventCount(page, 'Connected', 2);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 10_000);

  it('emits Disconnected when polling requests fail immediately, then reconnects', async () => {
    const pollingTimers = {
      ...timers,
      pollHoldMs: 80,
      disconnectLimitMs: 120,
    };
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
      timers: pollingTimers,
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    await page.routeWebSocket(/.*/, (ws) => {
      void ws.close();
    });
    const firstId = await createAndConnect(page, origin, { timers: pollingTimers });
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [firstId]);

    await page.route(`${origin}/networking/poll`, (route) => {
      void route.abort();
    });
    await page.route(`${origin}/networking/send`, (route) => {
      void route.abort();
    });
    await waitForHarnessEvent(page, 'Disconnected', 5_000);
    await page.unroute(`${origin}/networking/poll`);
    await page.unroute(`${origin}/networking/send`);
    const connected = await waitForHarnessEventCount(page, 'Connected', 2, 8_000);
    const secondId = connected[1]?.connectionId ?? '';
    expect(secondId).not.toBe(firstId);
    await waitForRoster(page, 'game-1', [secondId]);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 15_000);

  it('reconnects a polling client after a drop, rejoins Rooms, and uses a new Connection id', async () => {
    const pollingTimers = {
      ...timers,
      pollHoldMs: 80,
      disconnectLimitMs: 120,
    };
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
      timers: pollingTimers,
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    await page.routeWebSocket(/.*/, (ws) => {
      void ws.close();
    });
    const firstId = await createAndConnect(page, origin, { timers: pollingTimers });
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [firstId]);

    await page.route(`${origin}/networking/poll`, () => {
      // Cut polling from outside until the client gives up.
    });
    await waitForHarnessEvent(page, 'Disconnected');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    const connected = await waitForHarnessEventCount(page, 'Connected', 2, 8_000);
    const secondId = connected[1]?.connectionId ?? '';
    expect(secondId).not.toBe(firstId);
    await waitForRoster(page, 'game-1', [secondId]);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 15_000);
});
