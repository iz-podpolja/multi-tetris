import { createServer, type Server } from 'node:http';
import { Effect, Option, Stream } from 'effect';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createNetworkingServer, type NetworkingServerEvent, UnknownConnectionError } from './server';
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

describe('Rooms and bytes over WebSocket', () => {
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
  ): Promise<{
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
      authorizeJoin,
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    pages.push(page);
    return { origin, networking, page };
  }

  async function openClient(origin: string): Promise<{ readonly page: Page; readonly connectionId: string }> {
    const page = await openHarness(browser, origin);
    pages.push(page);
    const connectionId = await createAndConnect(page, origin);
    return { page, connectionId };
  }

  it('requires authorizeJoin to create a server', () => {
    const httpServer = createServer();
    expect(() =>
      createNetworkingServer({
        httpServer,
        authorizeJoin: undefined as unknown as (connectionId: string, roomId: string) => boolean,
      }),
    ).toThrow(/authorizeJoin/);
  });

  it('runs authorizeJoin on every join and gives the joining client the roster', async () => {
    const joins: Array<{ connectionId: string; roomId: string }> = [];
    const { origin, networking, page } = await startAttachedServer((connectionId, roomId) => {
      joins.push({ connectionId, roomId });
      return true;
    });
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');
    const connectionId = await createAndConnect(page, origin);
    await opened;

    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    expect(joins).toEqual([{ connectionId, roomId: 'game-1' }]);
    await waitForRoster(page, 'game-1', [connectionId]);

    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    expect(joins).toEqual([
      { connectionId, roomId: 'game-1' },
      { connectionId, roomId: 'game-1' },
    ]);
    const rosterEvents = (await harnessEvents(page)).filter(
      (event) => event._tag === 'RosterChanged' && event.roomId === 'game-1',
    );
    expect(rosterEvents.at(-1)?.connectionIds).toEqual([connectionId]);

    await harnessClose(page);
  });

  it('tells existing members when a Connection joins the Room', async () => {
    const { origin, page } = await startAttachedServer();
    const firstId = await createAndConnect(page, origin);
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [firstId]);

    const second = await openClient(origin);
    expect(await harnessJoin(second.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(second.page, 'game-1', [firstId, second.connectionId]);
    await waitForRoster(page, 'game-1', [firstId, second.connectionId]);

    await harnessClose(page);
    await harnessClose(second.page);
  });

  it('refuses a join with JoinRefusedError and leaves other Rooms unchanged', async () => {
    const { origin, networking, page } = await startAttachedServer((_connectionId, roomId) => roomId !== 'secret');
    const connectionId = await createAndConnect(page, origin);
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [connectionId]);

    expect(await harnessJoin(page, 'secret')).toEqual({ ok: false, tag: 'JoinRefusedError' });
    const secretRosters = (await harnessEvents(page)).filter(
      (event) => event._tag === 'RosterChanged' && event.roomId === 'secret',
    );
    expect(secretRosters).toEqual([]);

    await Effect.runPromise(networking.broadcast('game-1', new Uint8Array([9, 8, 7])));
    const message = await waitForHarnessEvent(page, 'MessageReceived');
    expect(message.bytes).toEqual([9, 8, 7]);
    await waitForRoster(page, 'game-1', [connectionId]);

    await harnessClose(page);
  });

  it('lets a Connection join several Rooms and leave one without receiving its messages', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const connectionId = await createAndConnect(page, origin);
    expect(await harnessJoin(page, 'alpha')).toEqual({ ok: true });
    expect(await harnessJoin(page, 'beta')).toEqual({ ok: true });
    await waitForRoster(page, 'alpha', [connectionId]);
    await waitForRoster(page, 'beta', [connectionId]);

    expect(await harnessLeave(page, 'alpha')).toEqual({ ok: true });
    await Effect.runPromise(networking.broadcast('alpha', new Uint8Array([1])));
    await Effect.runPromise(networking.broadcast('beta', new Uint8Array([2])));
    const message = await waitForHarnessEvent(page, 'MessageReceived');
    expect(message.bytes).toEqual([2]);
    const received = (await harnessEvents(page)).filter((event) => event._tag === 'MessageReceived');
    expect(received.map((event) => event.bytes)).toEqual([[2]]);

    await harnessClose(page);
  });

  it('sends opaque bytes to the server and names the Connection that sent them', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const received = waitForServerMessages(networking.events, 1);
    const connectionId = await createAndConnect(page, origin);

    expect(await harnessSend(page, [0, 1, 127, 128, 255])).toEqual({ ok: true });
    const messages = await received;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      _tag: 'MessageReceived',
      connectionId,
    });
    expect(Array.from(messages[0]?.bytes ?? [])).toEqual([0, 1, 127, 128, 255]);

    await harnessClose(page);
  });

  it('unicasts bytes to one Connection and broadcasts bytes to a Room', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const firstId = await createAndConnect(page, origin);
    const second = await openClient(origin);
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: true });
    expect(await harnessJoin(second.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(page, 'game-1', [firstId, second.connectionId]);
    await waitForRoster(second.page, 'game-1', [firstId, second.connectionId]);

    await Effect.runPromise(networking.send(firstId, new Uint8Array([4, 5])));
    const unicast = await waitForHarnessEvent(page, 'MessageReceived');
    expect(unicast.bytes).toEqual([4, 5]);
    expect((await harnessEvents(second.page)).some((event) => event._tag === 'MessageReceived')).toBe(false);

    await Effect.runPromise(networking.broadcast('game-1', new Uint8Array([6, 7])));
    await waitForHarnessEventCount(page, 'MessageReceived', 2);
    const broadcast = await waitForHarnessEvent(second.page, 'MessageReceived');
    expect(broadcast.bytes).toEqual([6, 7]);
    const firstMessages = (await harnessEvents(page)).filter((event) => event._tag === 'MessageReceived');
    expect(firstMessages.map((event) => event.bytes)).toEqual([
      [4, 5],
      [6, 7],
    ]);

    await harnessClose(page);
    await harnessClose(second.page);
  });

  it('delivers bytes unchanged and in order on one Connection', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const received = waitForServerMessages(networking.events, 3);
    const connectionId = await createAndConnect(page, origin);

    expect(await harnessSend(page, [1, 0, 255])).toEqual({ ok: true });
    expect(await harnessSend(page, [2, 3])).toEqual({ ok: true });
    expect(await harnessSend(page, [4])).toEqual({ ok: true });
    const fromClient = await received;
    expect(fromClient.map((event) => Array.from(event.bytes))).toEqual([[1, 0, 255], [2, 3], [4]]);

    await Effect.runPromise(networking.send(connectionId, new Uint8Array([10, 11])));
    await Effect.runPromise(networking.send(connectionId, new Uint8Array([12])));
    await Effect.runPromise(networking.send(connectionId, new Uint8Array([13, 14, 15])));
    const toClient = await waitForHarnessEventCount(page, 'MessageReceived', 3);
    expect(toClient.map((event) => event.bytes)).toEqual([[10, 11], [12], [13, 14, 15]]);

    await harnessClose(page);
  });

  it('fails client operations with NotConnectedError and unknown unicasts with UnknownConnectionError', async () => {
    const { origin, networking, page } = await startAttachedServer();
    await page.evaluate((url) => {
      (
        globalThis as unknown as {
          harness: { create: (options: { url: string }) => void };
        }
      ).harness.create({ url });
    }, origin);

    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: false, tag: 'NotConnectedError' });
    expect(await harnessLeave(page, 'game-1')).toEqual({ ok: false, tag: 'NotConnectedError' });
    expect(await harnessSend(page, [1])).toEqual({ ok: false, tag: 'NotConnectedError' });

    const connectionId = await createAndConnect(page, origin);
    await harnessClose(page);
    expect(await harnessJoin(page, 'game-1')).toEqual({ ok: false, tag: 'NotConnectedError' });
    expect(await harnessSend(page, [1])).toEqual({ ok: false, tag: 'NotConnectedError' });

    const error = await Effect.runPromise(Effect.flip(networking.send('missing-connection', new Uint8Array([1]))));
    expect(error).toBeInstanceOf(UnknownConnectionError);
    expect(error.connectionId).toBe('missing-connection');

    const closedError = await Effect.runPromise(Effect.flip(networking.send(connectionId, new Uint8Array([1]))));
    expect(closedError).toBeInstanceOf(UnknownConnectionError);
  });

  it('does not fail a pending join with NotConnectedError when leave cancels it', async () => {
    const { origin, networking, page } = await startAttachedServer();
    let heldRoster: string | undefined;
    await page.routeWebSocket(/.*/, (ws) => {
      const server = ws.connectToServer();
      server.onMessage((message) => {
        if (typeof message === 'string' && message.includes('"type":"roster"')) {
          heldRoster = message;
          return;
        }
        ws.send(message);
      });
      ws.onMessage((message) => {
        server.send(message);
      });
    });

    await createAndConnect(page, origin);
    const joining = harnessJoin(page, 'game-1');
    await expect.poll(() => heldRoster !== undefined).toBe(true);
    expect(await harnessLeave(page, 'game-1')).toEqual({ ok: true });
    const join = await joining;

    expect(join.ok).toBe(false);
    expect(join.tag).not.toBe('NotConnectedError');
    expect(await harnessSend(page, [1])).toEqual({ ok: true });
    expect((await harnessEvents(page)).some((event) => event._tag === 'Disconnected')).toBe(false);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('ignores a late roster after the client has already left the Room', async () => {
    const { origin, networking, page } = await startAttachedServer();
    let heldRoster: string | undefined;
    let clientSocket: { send: (message: string) => void } | undefined;
    await page.routeWebSocket(/.*/, (ws) => {
      clientSocket = ws;
      const server = ws.connectToServer();
      server.onMessage((message) => {
        if (typeof message === 'string' && message.includes('"type":"roster"')) {
          heldRoster = message;
          return;
        }
        ws.send(message);
      });
      ws.onMessage((message) => {
        server.send(message);
      });
    });

    const connectionId = await createAndConnect(page, origin);
    const joining = harnessJoin(page, 'game-1');
    await expect.poll(() => heldRoster !== undefined).toBe(true);
    expect(await harnessLeave(page, 'game-1')).toEqual({ ok: true });
    if (heldRoster !== undefined) {
      clientSocket?.send(heldRoster);
    }
    await joining.catch(() => undefined);
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    const rosterEvents = (await harnessEvents(page)).filter(
      (event) => event._tag === 'RosterChanged' && event.roomId === 'game-1',
    );
    expect(rosterEvents.at(-1)?.connectionIds ?? []).not.toContain(connectionId);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('removes a closed Connection from every Room and updates remaining rosters', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const firstId = await createAndConnect(page, origin);
    const second = await openClient(origin);
    expect(await harnessJoin(page, 'alpha')).toEqual({ ok: true });
    expect(await harnessJoin(page, 'beta')).toEqual({ ok: true });
    expect(await harnessJoin(second.page, 'alpha')).toEqual({ ok: true });
    expect(await harnessJoin(second.page, 'beta')).toEqual({ ok: true });
    await waitForRoster(page, 'alpha', [firstId, second.connectionId]);
    await waitForRoster(page, 'beta', [firstId, second.connectionId]);

    const closed = waitForServerEvent(networking.events, 'ConnectionClosed');
    await harnessClose(second.page);
    expect(await closed).toMatchObject({ _tag: 'ConnectionClosed', connectionId: second.connectionId });
    await waitForRoster(page, 'alpha', [firstId]);
    await waitForRoster(page, 'beta', [firstId]);

    await harnessClose(page);
  });
});
