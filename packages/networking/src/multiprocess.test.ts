import type { Server } from 'node:http';
import { Effect, Stream } from 'effect';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AdapterError,
  createMemoryBus,
  createMemoryStore,
  createNetworkingServer,
  type NetworkingBus,
  type NetworkingStore,
} from './server';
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
  harnessSendToPeer,
  launchBrowser,
  listen,
  openHarness,
  removeDir,
  waitForHarnessEvent,
  waitForHarnessEventCount,
  waitForRoster,
} from './testing/harness';

describe('Rooms across several server processes', () => {
  const servers: Array<Server> = [];
  const pages: Array<Page> = [];
  const networkingServers: Array<ReturnType<typeof createNetworkingServer>> = [];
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
    await Promise.all(
      networkingServers.splice(0).map(async (networking) => {
        await Effect.runPromise(Effect.exit(networking.stop()));
      }),
    );
    await Promise.all(servers.splice(0).map((server) => closeServer(server)));
  });

  afterAll(async () => {
    await browser.close();
    await removeDir(harnessDir);
  });

  async function startProcess(
    options: {
      readonly store?: NetworkingStore;
      readonly bus?: NetworkingBus;
      readonly timers?: { readonly leaseRenewMs?: number; readonly leaseExpireMs?: number };
    } = {},
  ): Promise<{
    readonly origin: string;
    readonly networking: ReturnType<typeof createNetworkingServer>;
  }> {
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
      store: options.store,
      bus: options.bus,
      timers: options.timers,
    });
    networkingServers.push(networking);
    await Effect.runPromise(networking.start());
    return { origin, networking };
  }

  async function openClient(origin: string): Promise<{ readonly page: Page; readonly connectionId: string }> {
    const page = await openHarness(browser, origin);
    pages.push(page);
    const connectionId = await createAndConnect(page, origin, { iceServers: [] });
    return { page, connectionId };
  }

  it('lets one process work with in-memory defaults when no store or bus is supplied', async () => {
    const { origin } = await startProcess();
    const first = await openClient(origin);
    const second = await openClient(origin);

    expect(await harnessJoin(first.page, 'game-1')).toEqual({ ok: true });
    expect(await harnessJoin(second.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(first.page, 'game-1', [first.connectionId, second.connectionId]);
    await waitForRoster(second.page, 'game-1', [first.connectionId, second.connectionId]);

    await harnessClose(first.page);
    await harnessClose(second.page);
  });

  it('shares a Room roster across two servers that use the same store and bus', async () => {
    const store = createMemoryStore();
    const bus = createMemoryBus();
    const first = await startProcess({ store, bus });
    const second = await startProcess({ store, bus });
    const clientA = await openClient(first.origin);
    const clientB = await openClient(second.origin);

    expect(await harnessJoin(clientA.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(clientA.page, 'game-1', [clientA.connectionId]);
    expect(await harnessJoin(clientB.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(clientA.page, 'game-1', [clientA.connectionId, clientB.connectionId]);
    await waitForRoster(clientB.page, 'game-1', [clientA.connectionId, clientB.connectionId]);

    await harnessClose(clientA.page);
    await harnessClose(clientB.page);
  });

  it('unicasts and broadcasts unchanged bytes across two servers in order', async () => {
    const store = createMemoryStore();
    const bus = createMemoryBus();
    const first = await startProcess({ store, bus });
    const second = await startProcess({ store, bus });
    const clientA = await openClient(first.origin);
    const clientB = await openClient(second.origin);

    expect(await harnessJoin(clientA.page, 'game-1')).toEqual({ ok: true });
    expect(await harnessJoin(clientB.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(clientA.page, 'game-1', [clientA.connectionId, clientB.connectionId]);
    await waitForRoster(clientB.page, 'game-1', [clientA.connectionId, clientB.connectionId]);

    await Effect.runPromise(first.networking.send(clientB.connectionId, new Uint8Array([1, 0, 255])));
    await Effect.runPromise(first.networking.send(clientB.connectionId, new Uint8Array([2, 3])));
    const unicasts = await waitForHarnessEventCount(clientB.page, 'MessageReceived', 2);
    expect(unicasts.map((event) => event.bytes)).toEqual([
      [1, 0, 255],
      [2, 3],
    ]);
    expect((await harnessEvents(clientA.page)).some((event) => event._tag === 'MessageReceived')).toBe(false);

    await Effect.runPromise(first.networking.broadcast('game-1', new Uint8Array([9, 8, 7])));
    await waitForHarnessEventCount(clientA.page, 'MessageReceived', 1);
    await waitForHarnessEventCount(clientB.page, 'MessageReceived', 3);
    const firstMessages = (await harnessEvents(clientA.page)).filter((event) => event._tag === 'MessageReceived');
    const secondMessages = (await harnessEvents(clientB.page)).filter((event) => event._tag === 'MessageReceived');
    expect(firstMessages.map((event) => event.bytes)).toEqual([[9, 8, 7]]);
    expect(secondMessages.map((event) => event.bytes)).toEqual([
      [1, 0, 255],
      [2, 3],
      [9, 8, 7],
    ]);

    await harnessClose(clientA.page);
    await harnessClose(clientB.page);
  });

  it('relays signalling so browsers on different processes can open a Peer link', async () => {
    const store = createMemoryStore();
    const bus = createMemoryBus();
    const first = await startProcess({ store, bus });
    const second = await startProcess({ store, bus });
    const clientA = await openClient(first.origin);
    const clientB = await openClient(second.origin);

    expect(await harnessJoin(clientA.page, 'game-1')).toEqual({ ok: true });
    expect(await harnessJoin(clientB.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(clientA.page, 'game-1', [clientA.connectionId, clientB.connectionId]);
    await waitForRoster(clientB.page, 'game-1', [clientA.connectionId, clientB.connectionId]);

    await waitForHarnessEvent(clientA.page, 'PeerOpened', 10_000, undefined, clientB.connectionId);
    await waitForHarnessEvent(clientB.page, 'PeerOpened', 10_000, undefined, clientA.connectionId);
    expect(await harnessSendToPeer(clientA.page, clientB.connectionId, [0, 1, 127, 128, 255])).toEqual({ ok: true });
    const received = await waitForHarnessEvent(
      clientB.page,
      'PeerMessageReceived',
      5_000,
      undefined,
      clientA.connectionId,
    );
    expect(received.bytes).toEqual([0, 1, 127, 128, 255]);

    await harnessClose(clientA.page);
    await harnessClose(clientB.page);
  }, 15_000);

  it('keeps membership in the store and never writes app payloads there', async () => {
    const inner = createMemoryStore();
    const recorded: Array<unknown> = [];
    const store: NetworkingStore = {
      addConnection: (connection) => {
        recorded.push(connection);
        return inner.addConnection(connection);
      },
      removeConnection: (connectionId) => {
        recorded.push(connectionId);
        return inner.removeConnection(connectionId);
      },
      processOf: (connectionId) => inner.processOf(connectionId),
      connectionsOf: (processId) => inner.connectionsOf(processId),
      joinRoom: (connectionId, roomId) => {
        recorded.push({ connectionId, roomId });
        return inner.joinRoom(connectionId, roomId);
      },
      leaveRoom: (connectionId, roomId) => inner.leaveRoom(connectionId, roomId),
      leaveAllRooms: (connectionId) => inner.leaveAllRooms(connectionId),
      members: (roomId) => inner.members(roomId),
      roomsOf: (connectionId) => inner.roomsOf(connectionId),
      renewLease: (processId, expireAfterMs) => inner.renewLease(processId, expireAfterMs),
      expiredProcesses: () => inner.expiredProcesses(),
      releaseLease: (processId) => inner.releaseLease(processId),
    };
    const bus = createMemoryBus();
    const first = await startProcess({ store, bus });
    const second = await startProcess({ store, bus });
    const clientA = await openClient(first.origin);
    const clientB = await openClient(second.origin);
    expect(await harnessJoin(clientA.page, 'game-1')).toEqual({ ok: true });
    expect(await harnessJoin(clientB.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(clientA.page, 'game-1', [clientA.connectionId, clientB.connectionId]);

    await Effect.runPromise(first.networking.send(clientB.connectionId, new Uint8Array([4, 5, 6])));
    await waitForHarnessEvent(clientB.page, 'MessageReceived');
    await Effect.runPromise(second.networking.broadcast('game-1', new Uint8Array([7, 8, 9])));
    await waitForHarnessEvent(clientA.page, 'MessageReceived');

    const serialized = JSON.stringify(recorded);
    expect(serialized.includes('4,5,6')).toBe(false);
    expect(serialized.includes('7,8,9')).toBe(false);
    expect(await Effect.runPromise(store.members('game-1'))).toEqual(
      expect.arrayContaining([clientA.connectionId, clientB.connectionId]),
    );

    await harnessClose(clientA.page);
    await harnessClose(clientB.page);
  });

  it('removes Connections from a process whose lease expired and updates remaining rosters', async () => {
    const inner = createMemoryStore();
    const owners = new Map<string, string>();
    let frozenProcessId: string | undefined;
    const store: NetworkingStore = {
      addConnection: (connection) => {
        owners.set(connection.connectionId, connection.processId);
        return inner.addConnection(connection);
      },
      removeConnection: (connectionId) => inner.removeConnection(connectionId),
      processOf: (connectionId) => inner.processOf(connectionId),
      connectionsOf: (processId) => inner.connectionsOf(processId),
      joinRoom: (connectionId, roomId) => inner.joinRoom(connectionId, roomId),
      leaveRoom: (connectionId, roomId) => inner.leaveRoom(connectionId, roomId),
      leaveAllRooms: (connectionId) => inner.leaveAllRooms(connectionId),
      members: (roomId) => inner.members(roomId),
      roomsOf: (connectionId) => inner.roomsOf(connectionId),
      renewLease: (processId, expireAfterMs) => {
        if (frozenProcessId !== undefined && processId === frozenProcessId) {
          return inner.renewLease(processId, 0);
        }
        return inner.renewLease(processId, expireAfterMs);
      },
      expiredProcesses: () => inner.expiredProcesses(),
      releaseLease: (processId) => inner.releaseLease(processId),
    };
    const bus = createMemoryBus();
    const timers = { leaseRenewMs: 40, leaseExpireMs: 80 };
    const first = await startProcess({ store, bus, timers });
    const second = await startProcess({ store, bus, timers });
    const clientA = await openClient(first.origin);
    const clientB = await openClient(second.origin);
    expect(await harnessJoin(clientA.page, 'game-1')).toEqual({ ok: true });
    expect(await harnessJoin(clientB.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(clientB.page, 'game-1', [clientA.connectionId, clientB.connectionId]);

    frozenProcessId = owners.get(clientA.connectionId);
    expect(frozenProcessId).toBeDefined();
    await waitForRoster(clientB.page, 'game-1', [clientB.connectionId], 5_000);

    await harnessClose(clientA.page);
    await harnessClose(clientB.page);
  });

  it('surfaces store and bus failures as AdapterError', async () => {
    const failingStore: NetworkingStore = {
      ...createMemoryStore(),
      processOf: () => Effect.fail(new AdapterError({ adapter: 'store', reason: 'unavailable' })),
    };
    const bus = createMemoryBus();
    const first = await startProcess({ store: failingStore, bus });
    const error = await Effect.runPromise(Effect.flip(first.networking.send('missing', new Uint8Array([1]))));
    expect(error).toBeInstanceOf(AdapterError);
    expect(error.adapter).toBe('store');

    const store = createMemoryStore();
    const failingBus: NetworkingBus = {
      subscribe: (processId, receive) => bus.subscribe(processId, receive),
      publish: () => Effect.fail(new AdapterError({ adapter: 'bus', reason: 'unavailable' })),
    };
    const second = await startProcess({ store, bus: failingBus });
    const third = await startProcess({ store, bus: createMemoryBus() });
    const remote = await openClient(third.origin);
    const busError = await Effect.runPromise(
      Effect.flip(second.networking.send(remote.connectionId, new Uint8Array([1]))),
    );
    expect(busError).toBeInstanceOf(AdapterError);
    expect(busError.adapter).toBe('bus');

    await harnessClose(remote.page);
  });

  it('surfaces a store failure on join as AdapterError instead of JoinRefusedError', async () => {
    const inner = createMemoryStore();
    const store: NetworkingStore = {
      ...inner,
      joinRoom: () => Effect.fail(new AdapterError({ adapter: 'store', reason: 'unavailable' })),
    };
    const { origin, networking } = await startProcess({ store, bus: createMemoryBus() });
    const client = await openClient(origin);

    expect(await harnessJoin(client.page, 'game-1')).not.toEqual({ ok: false, tag: 'JoinRefusedError' });
    const error = await Effect.runPromise(Effect.flip(networking.send(client.connectionId, new Uint8Array([1]))));
    expect(error).toBeInstanceOf(AdapterError);
    expect(error.adapter).toBe('store');

    await harnessClose(client.page);
    await Effect.runPromise(networking.stop());
  });

  it('surfaces a lease renewal failure as AdapterError without crashing', async () => {
    const inner = createMemoryStore();
    let failRenew = false;
    const store: NetworkingStore = {
      ...inner,
      renewLease: (processId, expireAfterMs) => {
        if (failRenew) {
          return Effect.fail(new AdapterError({ adapter: 'store', reason: 'unavailable' }));
        }
        return inner.renewLease(processId, expireAfterMs);
      },
    };
    const { origin, networking } = await startProcess({
      store,
      bus: createMemoryBus(),
      timers: { leaseRenewMs: 30, leaseExpireMs: 80 },
    });
    const client = await openClient(origin);
    failRenew = true;
    await new Promise((resolve) => {
      setTimeout(resolve, 80);
    });
    const error = await Effect.runPromise(Effect.flip(networking.send(client.connectionId, new Uint8Array([1]))));
    expect(error).toBeInstanceOf(AdapterError);
    expect(error.adapter).toBe('store');

    const health = await fetch(`${origin}/health`);
    expect(await health.text()).toBe('ok');
    await harnessClose(client.page);
  });

  it('surfaces a store failure while notifying a Room as AdapterError', async () => {
    const inner = createMemoryStore();
    let failMembers = false;
    const store: NetworkingStore = {
      ...inner,
      members: (roomId) => {
        if (failMembers) {
          return Effect.fail(new AdapterError({ adapter: 'store', reason: 'unavailable' }));
        }
        return inner.members(roomId);
      },
    };
    const { origin, networking } = await startProcess({ store, bus: createMemoryBus() });
    const client = await openClient(origin);
    failMembers = true;
    expect(await harnessJoin(client.page, 'game-1')).toEqual({ ok: true });
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    const error = await Effect.runPromise(Effect.flip(networking.send(client.connectionId, new Uint8Array([1]))));
    expect(error).toBeInstanceOf(AdapterError);
    expect(error.adapter).toBe('store');
    await harnessClose(client.page);
  });

  it('surfaces a store failure on leave as AdapterError', async () => {
    const inner = createMemoryStore();
    const store: NetworkingStore = {
      ...inner,
      leaveRoom: () => Effect.fail(new AdapterError({ adapter: 'store', reason: 'unavailable' })),
    };
    const { origin, networking } = await startProcess({ store, bus: createMemoryBus() });
    const client = await openClient(origin);
    expect(await harnessJoin(client.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(client.page, 'game-1', [client.connectionId]);
    expect(await harnessLeave(client.page, 'game-1')).toEqual({ ok: true });
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    const error = await Effect.runPromise(Effect.flip(networking.send(client.connectionId, new Uint8Array([1]))));
    expect(error).toBeInstanceOf(AdapterError);
    expect(error.adapter).toBe('store');
    await harnessClose(client.page);
  });

  it('lets a local send succeed after a remembered adapter failure has been observed', async () => {
    const inner = createMemoryStore();
    let failJoin = true;
    const store: NetworkingStore = {
      ...inner,
      joinRoom: (connectionId, roomId) => {
        if (failJoin) {
          failJoin = false;
          return Effect.fail(new AdapterError({ adapter: 'store', reason: 'unavailable' }));
        }
        return inner.joinRoom(connectionId, roomId);
      },
    };
    const { origin, networking } = await startProcess({ store, bus: createMemoryBus() });
    const client = await openClient(origin);
    expect(await harnessJoin(client.page, 'game-1')).not.toEqual({ ok: true });
    const first = await Effect.runPromise(Effect.flip(networking.send(client.connectionId, new Uint8Array([1]))));
    expect(first).toBeInstanceOf(AdapterError);

    const recovered = await openClient(origin);
    expect(await harnessJoin(recovered.page, 'game-1')).toEqual({ ok: true });
    await Effect.runPromise(networking.send(recovered.connectionId, new Uint8Array([2])));
    expect((await waitForHarnessEvent(recovered.page, 'MessageReceived')).bytes).toEqual([2]);

    await harnessClose(client.page);
    await harnessClose(recovered.page);
  });

  it('keeps a Connection that is still registering when a lease sweep runs', async () => {
    const inner = createMemoryStore();
    let releaseAdd: (() => void) | undefined;
    const addHeld = new Promise<void>((resolve) => {
      releaseAdd = resolve;
    });
    let addStarted = false;
    const store: NetworkingStore = {
      ...inner,
      addConnection: (connection) =>
        Effect.promise(async () => {
          addStarted = true;
          await addHeld;
          await Effect.runPromise(inner.addConnection(connection));
        }),
    };
    const { origin } = await startProcess({
      store,
      timers: { leaseRenewMs: 40, leaseExpireMs: 80 },
    });
    const page = await openHarness(browser, origin);
    pages.push(page);
    await page.evaluate((url) => {
      (
        globalThis as unknown as {
          harness: { create: (options: { url: string; iceServers: [] }) => void };
        }
      ).harness.create({ url, iceServers: [] });
    }, origin);
    const connecting = page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { connect: () => Promise<{ ok: boolean }> };
        }
      ).harness.connect(),
    );
    await expect.poll(() => addStarted).toBe(true);
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    releaseAdd?.();
    expect(await connecting).toEqual({ ok: true });
    const connected = await waitForHarnessEvent(page, 'Connected');
    expect(connected.connectionId).toEqual(expect.any(String));
    expect(await harnessSend(page, [9])).toEqual({ ok: true });
    expect((await harnessEvents(page)).some((event) => event._tag === 'Disconnected')).toBe(false);

    await harnessClose(page);
  });

  it('drops local Connections after this process lease was reaped', async () => {
    const inner = createMemoryStore();
    const owners = new Map<string, string>();
    let frozenProcessId: string | undefined;
    const store: NetworkingStore = {
      addConnection: (connection) => {
        owners.set(connection.connectionId, connection.processId);
        return inner.addConnection(connection);
      },
      removeConnection: (connectionId) => inner.removeConnection(connectionId),
      processOf: (connectionId) => inner.processOf(connectionId),
      connectionsOf: (processId) => inner.connectionsOf(processId),
      joinRoom: (connectionId, roomId) => inner.joinRoom(connectionId, roomId),
      leaveRoom: (connectionId, roomId) => inner.leaveRoom(connectionId, roomId),
      leaveAllRooms: (connectionId) => inner.leaveAllRooms(connectionId),
      members: (roomId) => inner.members(roomId),
      roomsOf: (connectionId) => inner.roomsOf(connectionId),
      renewLease: (processId, expireAfterMs) => {
        if (frozenProcessId !== undefined && processId === frozenProcessId) {
          return inner.renewLease(processId, 0);
        }
        return inner.renewLease(processId, expireAfterMs);
      },
      expiredProcesses: () => inner.expiredProcesses(),
      releaseLease: (processId) => inner.releaseLease(processId),
    };
    const bus = createMemoryBus();
    const timers = { leaseRenewMs: 40, leaseExpireMs: 80 };
    const first = await startProcess({ store, bus, timers });
    const second = await startProcess({ store, bus, timers });
    const clientA = await openClient(first.origin);
    const clientB = await openClient(second.origin);
    expect(await harnessJoin(clientA.page, 'game-1')).toEqual({ ok: true });
    expect(await harnessJoin(clientB.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(clientB.page, 'game-1', [clientA.connectionId, clientB.connectionId]);

    frozenProcessId = owners.get(clientA.connectionId);
    expect(frozenProcessId).toBeDefined();
    await waitForRoster(clientB.page, 'game-1', [clientB.connectionId], 5_000);
    frozenProcessId = undefined;
    await waitForHarnessEvent(clientA.page, 'Disconnected', 5_000);

    await harnessClose(clientA.page);
    await harnessClose(clientB.page);
  });

  it('surfaces a store failure on close as AdapterError', async () => {
    const inner = createMemoryStore();
    const store: NetworkingStore = {
      ...inner,
      leaveAllRooms: () => Effect.fail(new AdapterError({ adapter: 'store', reason: 'unavailable' })),
    };
    const { origin, networking } = await startProcess({ store, bus: createMemoryBus() });
    const client = await openClient(origin);
    expect(await harnessJoin(client.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(client.page, 'game-1', [client.connectionId]);

    const closed = Effect.runPromise(
      networking.events.pipe(
        Stream.filter((event) => event._tag === 'ConnectionClosed' && event.connectionId === client.connectionId),
        Stream.runHead,
      ),
    );
    await harnessClose(client.page);
    await closed;
    const error = await Effect.runPromise(Effect.flip(networking.stop()));
    expect(error).toBeInstanceOf(AdapterError);
    expect(error.adapter).toBe('store');
  });
});
