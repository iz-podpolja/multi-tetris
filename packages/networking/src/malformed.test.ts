import type { Server } from 'node:http';
import { Effect, Option, Stream } from 'effect';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createNetworkingServer, type NetworkingServerEvent } from './server';
import {
  bundleBrowserHarness,
  closeServer,
  createAndConnect,
  createHostServer,
  harnessClose,
  harnessSend,
  launchBrowser,
  listen,
  openHarness,
  removeDir,
  waitForHarnessEvent,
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

describe('Malformed frames', () => {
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

  async function startAttachedServer(): Promise<{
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
      timers: { pollHoldMs: 200 },
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    return { port, origin, networking, page };
  }

  it('ignores a malformed WebSocket control frame and still delivers later app bytes', async () => {
    const { port, origin, networking, page } = await startAttachedServer();
    const connectionId = await createAndConnect(page, origin);
    const received = waitForServerMessages(networking.events, 1);

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/networking`, {
        origin,
      });
      socket.once('error', reject);
      socket.once('open', () => {
        socket.send('{not-json');
        socket.close();
        resolve();
      });
    });

    expect(await harnessSend(page, [1, 2, 3])).toEqual({ ok: true });
    const messages = await received;
    expect(messages[0]).toMatchObject({ _tag: 'MessageReceived', connectionId });
    expect(Array.from(messages[0]?.bytes ?? [])).toEqual([1, 2, 3]);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('refuses malformed polling batches on send and poll without dropping a live Connection', async () => {
    const { origin, networking, page } = await startAttachedServer();
    await page.routeWebSocket(/.*/, (ws) => {
      void ws.close();
    });

    let connectionId = '';
    let secret = '';
    await page.route(`${origin}/networking`, async (route) => {
      if (route.request().method() !== 'POST' || new URL(route.request().url()).pathname !== '/networking') {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const body = (await response.json()) as { connectionId?: string; secret?: string };
      if (typeof body.connectionId === 'string') {
        connectionId = body.connectionId;
      }
      if (typeof body.secret === 'string') {
        secret = body.secret;
      }
      await route.fulfill({ response });
    });

    const openedId = await createAndConnect(page, origin);
    expect(connectionId).toBe(openedId);
    expect(secret).not.toBe('');

    const headers = {
      origin,
      'content-type': 'application/octet-stream',
      'x-networking-connection-id': connectionId,
      'x-networking-connection-secret': secret,
    };

    const truncated = await fetch(`${origin}/networking/send`, {
      method: 'POST',
      headers,
      body: new Uint8Array([0, 0, 0]),
    });
    expect(truncated.status).toBe(400);

    const badKind = await fetch(`${origin}/networking/send`, {
      method: 'POST',
      headers,
      body: new Uint8Array([0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 9, 0, 0, 0, 0]),
    });
    expect(badKind.status).toBe(400);

    const malformedPoll = await fetch(`${origin}/networking/poll`, {
      method: 'POST',
      headers,
      body: new Uint8Array([1, 2, 3]),
    });
    expect(malformedPoll.status).toBe(400);

    const received = waitForServerMessages(networking.events, 1);
    expect(await harnessSend(page, [4, 5, 6])).toEqual({ ok: true });
    expect(Array.from((await received)[0]?.bytes ?? [])).toEqual([4, 5, 6]);

    await Effect.runPromise(networking.send(connectionId, new Uint8Array([7, 8])));
    expect((await waitForHarnessEvent(page, 'MessageReceived')).bytes).toEqual([7, 8]);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('refuses a polling body larger than the Connection queue limit', async () => {
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
      limits: { queueBytes: 1024, messageBytes: 512 },
    });
    await Effect.runPromise(networking.start());

    const oversized = await fetch(`${origin}/networking/send`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/octet-stream' },
      body: new Uint8Array(2048),
    });
    expect(oversized.status).toBe(413);

    const health = await fetch(`${origin}/health`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('ok');

    await Effect.runPromise(networking.stop());
  });

  it('keeps the attached server usable after an aborted polling request', async () => {
    const { origin, networking } = await startAttachedServer();
    const controller = new AbortController();
    const aborted = fetch(`${origin}/networking/send`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/octet-stream' },
      body: new Uint8Array(32),
      signal: controller.signal,
    });
    controller.abort();
    await aborted.catch(() => undefined);

    const health = await fetch(`${origin}/health`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('ok');

    await Effect.runPromise(networking.stop());
  });

  it('keeps the attached server usable after raw malformed requests', async () => {
    const { port, origin, networking } = await startAttachedServer();

    const garbageOpen = await fetch(`${origin}/networking`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: '{',
    });
    expect(garbageOpen.status).toBe(200);

    const missingAuth = await fetch(`${origin}/networking/send`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/octet-stream' },
      body: new Uint8Array([0, 1, 2, 3]),
    });
    expect(missingAuth.status).toBe(403);

    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/networking`, { origin });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    socket.send('{"type":"join"}');
    socket.send(Buffer.from([9, 9, 9]));
    await opened;
    socket.close();

    await Effect.runPromise(networking.stop());
  });
});
