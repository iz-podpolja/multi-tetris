import type { Server } from 'node:http';
import { Effect, Option, Stream } from 'effect';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createNetworkingServer, MessageTooLargeError, type NetworkingServerEvent } from './server';
import {
  bundleBrowserHarness,
  closeServer,
  createAndConnect,
  createHostServer,
  harnessClose,
  harnessJoin,
  harnessSend,
  harnessSendFilled,
  launchBrowser,
  listen,
  openHarness,
  removeDir,
  waitForHarnessEvent,
  waitForHarnessEventCount,
  waitForRoster,
} from './testing/harness';

const defaultMessageBytes = 64 * 1024;
const defaultQueueBytes = 1024 * 1024;

async function throttlePage(page: Page): Promise<() => Promise<void>> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    downloadThroughput: 0,
    uploadThroughput: 0,
    latency: 0,
  });
  return async () => {
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      downloadThroughput: -1,
      uploadThroughput: -1,
      latency: 0,
    });
  };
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

function collectServerEvents(events: Stream.Stream<NetworkingServerEvent>): {
  readonly items: Array<NetworkingServerEvent>;
} {
  const items: Array<NetworkingServerEvent> = [];
  Effect.runFork(Stream.runForEach(events, (event) => Effect.sync(() => items.push(event))));
  return { items };
}

async function waitForCollectedEvent(
  collected: { readonly items: Array<NetworkingServerEvent> },
  tag: NetworkingServerEvent['_tag'],
  timeoutMs = 10_000,
): Promise<NetworkingServerEvent> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const match = collected.items.find((event) => event._tag === tag);
    if (match !== undefined) {
      return match;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  throw new Error(`missing server event ${tag}`);
}

describe('Client-server size and queue limits', () => {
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

  async function startAttachedServer(options?: {
    readonly limits?: { readonly messageBytes?: number; readonly queueBytes?: number };
    readonly timers?: Record<string, number>;
  }): Promise<{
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
      authorizeJoin: () => true,
      limits: options?.limits,
      timers: options?.timers,
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    return { port, origin, networking, page };
  }

  it('still joins a Room when the app message limit is smaller than a roster', async () => {
    const { origin, networking, page } = await startAttachedServer({
      limits: { messageBytes: 16 },
    });
    const connectionId = await createAndConnect(page, origin, { limits: { messageBytes: 16 } });
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [connectionId]);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('fails a client send larger than 64 KiB with MessageTooLargeError', async () => {
    const { origin, networking, page } = await startAttachedServer();
    await createAndConnect(page, origin);

    expect(await harnessSendFilled(page, defaultMessageBytes + 1)).toEqual({
      ok: false,
      tag: 'MessageTooLargeError',
    });

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('accepts a client send of exactly 64 KiB', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const received = waitForServerEvent(networking.events, 'MessageReceived');
    await createAndConnect(page, origin);

    expect(await harnessSendFilled(page, defaultMessageBytes)).toEqual({ ok: true });
    const message = await received;
    expect(message._tag).toBe('MessageReceived');
    if (message._tag === 'MessageReceived') {
      expect(message.bytes.byteLength).toBe(defaultMessageBytes);
    }

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('fails a server send larger than 64 KiB with MessageTooLargeError', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const connectionId = await createAndConnect(page, origin);

    const error = await Effect.runPromise(
      Effect.flip(networking.send(connectionId, new Uint8Array(defaultMessageBytes + 1))),
    );
    expect(error).toBeInstanceOf(MessageTooLargeError);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('delivers a server send of exactly 64 KiB', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const connectionId = await createAndConnect(page, origin);

    await Effect.runPromise(networking.send(connectionId, new Uint8Array(defaultMessageBytes)));
    const message = await waitForHarnessEvent(page, 'MessageReceived');
    expect(message.bytes).toHaveLength(defaultMessageBytes);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('closes the Connection when the server receives a message larger than 64 KiB', async () => {
    const { port, origin, networking } = await startAttachedServer();
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');

    const connectionId = await new Promise<string>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/networking`, { origin });
      socket.once('error', reject);
      socket.once('close', () => {
        socket.removeListener('error', reject);
      });
      socket.once('message', (data) => {
        const parsed = JSON.parse(String(data)) as { connectionId?: string };
        if (typeof parsed.connectionId !== 'string') {
          reject(new Error('missing connection id'));
          return;
        }
        socket.send(Buffer.alloc(defaultMessageBytes + 1));
        resolve(parsed.connectionId);
      });
    });
    await opened;

    const closed = await waitForServerEvent(networking.events, 'ConnectionClosed');
    expect(closed).toMatchObject({ _tag: 'ConnectionClosed', connectionId });

    await Effect.runPromise(networking.stop());
  });

  it('closes the Connection when the client receives a message larger than 64 KiB', async () => {
    const { origin, networking, page } = await startAttachedServer();
    await page.routeWebSocket(/.*/, (ws) => {
      const server = ws.connectToServer();
      server.onMessage((message) => {
        ws.send(message);
      });
      ws.onMessage((message) => {
        server.send(message);
      });
      void waitForHarnessEvent(page, 'Connected').then(() => {
        ws.send(Buffer.alloc(defaultMessageBytes + 1));
      });
    });

    const firstId = await createAndConnect(page, origin);
    await waitForHarnessEvent(page, 'Disconnected');
    const reconnected = await waitForHarnessEventCount(page, 'Connected', 2);
    expect(reconnected[1]?.connectionId).not.toBe(firstId);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('closes a slow Connection that exceeds the 1 MiB queue and lets the client reconnect', async () => {
    const { origin, networking, page } = await startAttachedServer({
      timers: { reconnectInitialMaxMs: 20, reconnectMaxDelayMs: 40, reconnectStableMs: 50 },
    });
    const collected = collectServerEvents(networking.events);
    const connectionId = await createAndConnect(page, origin, {
      timers: { reconnectInitialMaxMs: 20, reconnectMaxDelayMs: 40, reconnectStableMs: 50 },
    });

    const restore = await throttlePage(page);
    const chunk = new Uint8Array(defaultMessageBytes);
    for (let sent = 0; sent <= defaultQueueBytes * 4; sent += chunk.byteLength) {
      await Effect.runPromise(Effect.exit(networking.send(connectionId, chunk)));
    }
    expect(await waitForCollectedEvent(collected, 'ConnectionClosed', 15_000)).toMatchObject({
      _tag: 'ConnectionClosed',
      connectionId,
    });

    await restore();
    await waitForHarnessEvent(page, 'Disconnected', 10_000);
    const reconnected = await waitForHarnessEventCount(page, 'Connected', 2, 10_000);
    expect(reconnected[1]?.connectionId).not.toBe(connectionId);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('delivers every queued message after a slow Connection starts reading again', async () => {
    const { origin, networking, page } = await startAttachedServer({
      limits: { messageBytes: 64, queueBytes: 32 * 1024 },
    });
    const connectionId = await createAndConnect(page, origin, {
      limits: { messageBytes: 64, queueBytes: 32 * 1024 },
    });

    const restore = await throttlePage(page);
    await Effect.runPromise(networking.send(connectionId, new Uint8Array([1, 1, 1])));
    await Effect.runPromise(networking.send(connectionId, new Uint8Array([2, 2, 2])));
    await Effect.runPromise(networking.send(connectionId, new Uint8Array([3, 3, 3])));
    await restore();

    const received = await waitForHarnessEventCount(page, 'MessageReceived', 3);
    expect(received.map((event) => event.bytes)).toEqual([
      [1, 1, 1],
      [2, 2, 2],
      [3, 3, 3],
    ]);
    expect((await harnessSend(page, [9])).ok).toBe(true);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('honors overridden message and queue limits', async () => {
    const messageBytes = 32 * 1024;
    const queueBytes = 128 * 1024;
    const { origin, networking, page } = await startAttachedServer({
      limits: { messageBytes, queueBytes },
      timers: { reconnectInitialMaxMs: 20, reconnectMaxDelayMs: 40, reconnectStableMs: 50 },
    });
    const collected = collectServerEvents(networking.events);
    const connectionId = await createAndConnect(page, origin, {
      limits: { messageBytes, queueBytes },
      timers: { reconnectInitialMaxMs: 20, reconnectMaxDelayMs: 40, reconnectStableMs: 50 },
    });

    expect(await harnessSendFilled(page, messageBytes + 1)).toEqual({ ok: false, tag: 'MessageTooLargeError' });
    expect(await harnessSendFilled(page, messageBytes)).toEqual({ ok: true });
    const tooLarge = await Effect.runPromise(
      Effect.flip(networking.send(connectionId, new Uint8Array(messageBytes + 1))),
    );
    expect(tooLarge).toBeInstanceOf(MessageTooLargeError);

    const restore = await throttlePage(page);
    const chunk = new Uint8Array(messageBytes);
    for (let sent = 0; sent <= queueBytes * 16; sent += chunk.byteLength) {
      await Effect.runPromise(Effect.exit(networking.send(connectionId, chunk)));
    }
    expect(await waitForCollectedEvent(collected, 'ConnectionClosed')).toMatchObject({
      _tag: 'ConnectionClosed',
      connectionId,
    });

    await restore();
    await waitForHarnessEventCount(page, 'Connected', 2, 10_000);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 15_000);

  it('delivers a max-size polling message when the queue limit is smaller than that message', async () => {
    const timers = { websocketWaitMs: 40 };
    const limits = { messageBytes: 64, queueBytes: 32 };
    const { origin, networking, page } = await startAttachedServer({ limits, timers });
    await page.routeWebSocket(/.*/, (ws) => {
      void ws.close();
    });
    await createAndConnect(page, origin, { limits, timers });

    const received = waitForServerEvent(networking.events, 'MessageReceived');
    expect(await harnessSendFilled(page, 64)).toEqual({ ok: true });
    const message = await received;
    expect(message._tag).toBe('MessageReceived');
    if (message._tag === 'MessageReceived') {
      expect(message.bytes.byteLength).toBe(64);
    }

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('closes a slow polling Connection that exceeds the queue limit', async () => {
    const timers = {
      websocketWaitMs: 40,
      reconnectInitialMaxMs: 20,
      reconnectMaxDelayMs: 40,
      reconnectStableMs: 50,
      pollHoldMs: 200,
      disconnectLimitMs: 2_000,
    };
    const { origin, networking, page } = await startAttachedServer({
      limits: { messageBytes: 64, queueBytes: 32 },
      timers,
    });
    await page.routeWebSocket(/.*/, (ws) => {
      void ws.close();
    });
    const heldPolls: Array<{ abort: () => Promise<void> }> = [];
    await page.route('**/networking/poll', (route) => {
      heldPolls.push(route);
    });
    const connectionId = await createAndConnect(page, origin, {
      limits: { messageBytes: 64, queueBytes: 32 },
      timers,
    });
    const closed = waitForServerEvent(networking.events, 'ConnectionClosed', '10 seconds');
    for (let index = 0; index < 8; index += 1) {
      await Effect.runPromise(Effect.exit(networking.send(connectionId, new Uint8Array(16))));
    }
    expect(await closed).toMatchObject({ _tag: 'ConnectionClosed', connectionId });
    await page.unroute('**/networking/poll');
    await Promise.all(
      heldPolls.map(async (route) => {
        try {
          await route.abort();
        } catch {
          // The route may already have been aborted with the Connection.
        }
      }),
    );
    await waitForHarnessEventCount(page, 'Connected', 2, 10_000);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 20_000);
});
