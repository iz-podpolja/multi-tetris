import type { Server } from 'node:http';
import { Effect } from 'effect';
import type { Browser, BrowserContext, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createNetworkingServer } from './server';
import {
  bundleBrowserHarness,
  closeServer,
  createAndConnect,
  createHostServer,
  harnessClose,
  harnessEvents,
  harnessJoin,
  harnessLeave,
  harnessSendToPeer,
  launchBrowser,
  listen,
  removeDir,
  waitForHarnessEvent,
  waitForHarnessEventCount,
  waitForRoster,
} from './testing/harness';

describe('P2P mesh', () => {
  const servers: Array<Server> = [];
  const contexts: Array<BrowserContext> = [];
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
    await Promise.all(contexts.splice(0).map((context) => context.close()));
    await Promise.all(servers.splice(0).map((server) => closeServer(server)));
  });

  afterAll(async () => {
    await browser.close();
    await removeDir(harnessDir);
  });

  async function startAttachedServer(): Promise<{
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
    });
    await Effect.runPromise(networking.start());
    return { origin, networking };
  }

  async function openClient(
    origin: string,
    options: { readonly trackPeers?: boolean; readonly proxySockets?: boolean } = {},
  ): Promise<{
    readonly page: Page;
    readonly connectionId: string;
    readonly sockets?: { drop: () => void };
  }> {
    const context = await browser.newContext();
    contexts.push(context);
    const page = await context.newPage();
    pages.push(page);
    if (options.trackPeers === true) {
      await page.addInitScript(() => {
        const Original = window.RTCPeerConnection;
        const pcs: Array<RTCPeerConnection> = [];
        (window as unknown as { __pcs: Array<RTCPeerConnection> }).__pcs = pcs;
        window.RTCPeerConnection = class extends Original {
          constructor(config?: RTCConfiguration) {
            super(config);
            pcs.push(this);
          }
          override async addIceCandidate(candidate?: RTCIceCandidateInit | RTCIceCandidate | null) {
            return super.addIceCandidate(candidate as RTCIceCandidateInit);
          }
        };
      });
    }
    let sockets: { drop: () => void } | undefined;
    if (options.proxySockets === true) {
      const tracked: Array<{ close: () => Promise<void> | void }> = [];
      await page.routeWebSocket(/.*/, (ws) => {
        tracked.push(ws);
        ws.connectToServer();
      });
      sockets = {
        drop: () => {
          void tracked.at(-1)?.close();
        },
      };
    }
    await page.goto(`${origin}/harness`);
    await page.waitForFunction(() => 'harness' in globalThis);
    const connectionId = await createAndConnect(page, origin, { iceServers: [] });
    return { page, connectionId, sockets };
  }

  async function closePeerLink(page: Page, index = 0): Promise<void> {
    await page.evaluate((peerIndex) => {
      const pcs = (window as unknown as { __pcs?: Array<RTCPeerConnection> }).__pcs ?? [];
      const live = pcs.filter((pc) => pc.connectionState !== 'closed');
      live[peerIndex]?.close();
    }, index);
  }

  async function openPeerLinkCount(page: Page): Promise<number> {
    return page.evaluate(() => {
      const pcs = (window as unknown as { __pcs?: Array<RTCPeerConnection> }).__pcs ?? [];
      return pcs.filter((pc) => pc.connectionState !== 'closed').length;
    });
  }

  it('opens one P2P link when two browsers join the same Room', async () => {
    const { origin, networking } = await startAttachedServer();
    const first = await openClient(origin);
    const second = await openClient(origin);

    expect(await harnessJoin(first.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(first.page, 'game-1', [first.connectionId]);
    expect(await harnessJoin(second.page, 'game-1')).toEqual({ ok: true });
    await waitForRoster(first.page, 'game-1', [first.connectionId, second.connectionId]);
    await waitForRoster(second.page, 'game-1', [first.connectionId, second.connectionId]);

    const firstOpened = await waitForHarnessEvent(first.page, 'PeerOpened', 10_000, undefined, second.connectionId);
    const secondOpened = await waitForHarnessEvent(second.page, 'PeerOpened', 10_000, undefined, first.connectionId);
    expect(firstOpened.connectionId).toBe(second.connectionId);
    expect(secondOpened.connectionId).toBe(first.connectionId);

    await harnessClose(first.page);
    await harnessClose(second.page);
    await Effect.runPromise(networking.stop());
  }, 15_000);

  it('forms a mesh among three browsers and delivers sendToPeer bytes', async () => {
    const { origin, networking } = await startAttachedServer();
    const first = await openClient(origin);
    const second = await openClient(origin);
    const third = await openClient(origin);
    const clients = [first, second, third];

    for (const client of clients) {
      expect(await harnessJoin(client.page, 'game-1')).toEqual({ ok: true });
    }
    const ids = clients.map((client) => client.connectionId);
    for (const client of clients) {
      await waitForRoster(client.page, 'game-1', ids);
      await waitForHarnessEventCount(client.page, 'PeerOpened', 2, 10_000);
      const opened = (await harnessEvents(client.page))
        .filter((event) => event._tag === 'PeerOpened')
        .map((event) => event.connectionId)
        .sort();
      expect(opened).toEqual(ids.filter((id) => id !== client.connectionId).sort());
    }

    expect(await harnessSendToPeer(first.page, second.connectionId, [0, 1, 127, 128, 255])).toEqual({ ok: true });
    const received = await waitForHarnessEvent(
      second.page,
      'PeerMessageReceived',
      5_000,
      undefined,
      first.connectionId,
    );
    expect(received.bytes).toEqual([0, 1, 127, 128, 255]);
    expect((await harnessEvents(third.page)).some((event) => event._tag === 'PeerMessageReceived')).toBe(false);
    expect((await harnessEvents(second.page)).some((event) => event._tag === 'MessageReceived')).toBe(false);

    expect(await harnessSendToPeer(first.page, second.connectionId, [1])).toEqual({ ok: true });
    expect(await harnessSendToPeer(first.page, second.connectionId, [2])).toEqual({ ok: true });
    expect(await harnessSendToPeer(first.page, second.connectionId, [3])).toEqual({ ok: true });
    await waitForHarnessEventCount(second.page, 'PeerMessageReceived', 4, 5_000);
    const payloads = (await harnessEvents(second.page))
      .filter((event) => event._tag === 'PeerMessageReceived')
      .map((event) => event.bytes);
    expect(payloads).toEqual(expect.arrayContaining([[0, 1, 127, 128, 255], [1], [2], [3]]));

    for (const client of clients) {
      await harnessClose(client.page);
    }
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('keeps one link when a pair shares several Rooms and closes it when they share none', async () => {
    const { origin, networking } = await startAttachedServer();
    const first = await openClient(origin, { trackPeers: true });
    const second = await openClient(origin, { trackPeers: true });

    expect(await harnessJoin(first.page, 'alpha')).toEqual({ ok: true });
    expect(await harnessJoin(second.page, 'alpha')).toEqual({ ok: true });
    await waitForHarnessEvent(first.page, 'PeerOpened', 10_000, undefined, second.connectionId);
    await waitForHarnessEvent(second.page, 'PeerOpened', 10_000, undefined, first.connectionId);

    expect(await harnessJoin(first.page, 'beta')).toEqual({ ok: true });
    expect(await harnessJoin(second.page, 'beta')).toEqual({ ok: true });
    await waitForRoster(first.page, 'beta', [first.connectionId, second.connectionId]);
    await waitForRoster(second.page, 'beta', [first.connectionId, second.connectionId]);
    expect((await harnessEvents(first.page)).filter((event) => event._tag === 'PeerOpened')).toHaveLength(1);
    expect(await openPeerLinkCount(first.page)).toBe(1);

    expect(await harnessLeave(first.page, 'alpha')).toEqual({ ok: true });
    expect(await harnessSendToPeer(first.page, second.connectionId, [9])).toEqual({ ok: true });
    const stillOpen = await waitForHarnessEvent(
      second.page,
      'PeerMessageReceived',
      5_000,
      undefined,
      first.connectionId,
    );
    expect(stillOpen.bytes).toEqual([9]);

    expect(await harnessLeave(first.page, 'beta')).toEqual({ ok: true });
    await waitForHarnessEvent(first.page, 'PeerLost', 5_000, undefined, second.connectionId);
    await waitForHarnessEvent(second.page, 'PeerLost', 5_000, undefined, first.connectionId);
    expect(await harnessSendToPeer(first.page, second.connectionId, [8])).toEqual({
      ok: false,
      tag: 'PeerUnavailableError',
    });

    await harnessClose(first.page);
    await harnessClose(second.page);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('fails sendToPeer with PeerUnavailableError before a link opens', async () => {
    const { origin, networking } = await startAttachedServer();
    const first = await openClient(origin);
    expect(await harnessSendToPeer(first.page, 'missing-peer', [1])).toEqual({
      ok: false,
      tag: 'PeerUnavailableError',
    });
    await harnessClose(first.page);
    await Effect.runPromise(networking.stop());
  });

  it('leaves other links and the Connection working when one P2P link fails', async () => {
    const { origin, networking } = await startAttachedServer();
    const first = await openClient(origin, { trackPeers: true });
    const second = await openClient(origin, { trackPeers: true });
    const third = await openClient(origin, { trackPeers: true });
    for (const client of [first, second, third]) {
      expect(await harnessJoin(client.page, 'game-1')).toEqual({ ok: true });
    }
    for (const client of [first, second, third]) {
      await waitForHarnessEventCount(client.page, 'PeerOpened', 2, 10_000);
    }

    await closePeerLink(first.page, 0);
    const lost = await waitForHarnessEvent(first.page, 'PeerLost', 5_000);
    const lostId = lost.connectionId;
    expect(lostId === second.connectionId || lostId === third.connectionId).toBe(true);
    const remainingId = lostId === second.connectionId ? third.connectionId : second.connectionId;
    const remainingPage = lostId === second.connectionId ? third.page : second.page;

    expect(await harnessSendToPeer(first.page, remainingId, [4, 5])).toEqual({ ok: true });
    const remaining = await waitForHarnessEvent(
      remainingPage,
      'PeerMessageReceived',
      5_000,
      undefined,
      first.connectionId,
    );
    expect(remaining.bytes).toEqual([4, 5]);

    expect(await harnessSendToPeer(second.page, third.connectionId, [6])).toEqual({ ok: true });
    const betweenOthers = await waitForHarnessEvent(
      third.page,
      'PeerMessageReceived',
      5_000,
      undefined,
      second.connectionId,
    );
    expect(betweenOthers.bytes).toEqual([6]);

    await Effect.runPromise(networking.broadcast('game-1', new Uint8Array([7, 7])));
    await waitForHarnessEvent(first.page, 'MessageReceived');
    await waitForHarnessEvent(second.page, 'MessageReceived');
    await waitForHarnessEvent(third.page, 'MessageReceived');

    await harnessClose(first.page);
    await harnessClose(second.page);
    await harnessClose(third.page);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('retries a failed link while both Connections still share a Room', async () => {
    const { origin, networking } = await startAttachedServer();
    const first = await openClient(origin, { trackPeers: true });
    const second = await openClient(origin, { trackPeers: true });
    expect(await harnessJoin(first.page, 'game-1')).toEqual({ ok: true });
    expect(await harnessJoin(second.page, 'game-1')).toEqual({ ok: true });
    await waitForHarnessEvent(first.page, 'PeerOpened', 10_000, undefined, second.connectionId);
    await waitForHarnessEvent(second.page, 'PeerOpened', 10_000, undefined, first.connectionId);

    await closePeerLink(first.page, 0);
    await waitForHarnessEvent(first.page, 'PeerLost', 5_000, undefined, second.connectionId);
    await waitForHarnessEventCount(first.page, 'PeerOpened', 2, 10_000);
    await waitForHarnessEventCount(second.page, 'PeerOpened', 2, 10_000);

    expect(await harnessSendToPeer(first.page, second.connectionId, [1, 2, 3])).toEqual({ ok: true });
    const recovered = await waitForHarnessEventCount(second.page, 'PeerMessageReceived', 1, 5_000);
    expect(recovered[0]?.bytes).toEqual([1, 2, 3]);

    await harnessClose(first.page);
    await harnessClose(second.page);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('does not open P2P links or relay payloads between Connections that share no Room', async () => {
    const { origin, networking } = await startAttachedServer();
    const first = await openClient(origin);
    const second = await openClient(origin);
    const outsider = await openClient(origin);

    expect(await harnessJoin(first.page, 'alpha')).toEqual({ ok: true });
    expect(await harnessJoin(second.page, 'alpha')).toEqual({ ok: true });
    expect(await harnessJoin(outsider.page, 'beta')).toEqual({ ok: true });
    await waitForHarnessEvent(first.page, 'PeerOpened', 10_000, undefined, second.connectionId);

    expect((await harnessEvents(first.page)).some((event) => event.connectionId === outsider.connectionId)).toBe(false);
    expect((await harnessEvents(outsider.page)).some((event) => event._tag === 'PeerOpened')).toBe(false);
    expect(await harnessSendToPeer(first.page, outsider.connectionId, [1])).toEqual({
      ok: false,
      tag: 'PeerUnavailableError',
    });

    expect(await harnessSendToPeer(first.page, second.connectionId, [2, 2])).toEqual({ ok: true });
    await waitForHarnessEvent(second.page, 'PeerMessageReceived', 5_000, undefined, first.connectionId);
    expect((await harnessEvents(outsider.page)).some((event) => event._tag === 'PeerMessageReceived')).toBe(false);
    expect((await harnessEvents(second.page)).some((event) => event._tag === 'MessageReceived')).toBe(false);

    await harnessClose(first.page);
    await harnessClose(second.page);
    await harnessClose(outsider.page);
    await Effect.runPromise(networking.stop());
  }, 20_000);

  it('rebuilds the mesh after reconnect and does not reuse links under the old id', async () => {
    const { origin, networking } = await startAttachedServer();
    const first = await openClient(origin, { proxySockets: true });
    const second = await openClient(origin);
    expect(await harnessJoin(first.page, 'game-1')).toEqual({ ok: true });
    expect(await harnessJoin(second.page, 'game-1')).toEqual({ ok: true });
    await waitForHarnessEvent(first.page, 'PeerOpened', 10_000, undefined, second.connectionId);
    await waitForHarnessEvent(second.page, 'PeerOpened', 10_000, undefined, first.connectionId);

    first.sockets?.drop();
    await waitForHarnessEvent(first.page, 'Disconnected');
    const reconnected = await waitForHarnessEventCount(first.page, 'Connected', 2, 10_000);
    const newId = reconnected[1]?.connectionId;
    expect(newId).toEqual(expect.any(String));
    expect(newId).not.toBe(first.connectionId);

    await waitForHarnessEvent(second.page, 'PeerOpened', 10_000, undefined, newId);
    await waitForHarnessEvent(first.page, 'PeerOpened', 10_000, undefined, second.connectionId);
    expect(await harnessSendToPeer(first.page, second.connectionId, [3, 1])).toEqual({ ok: true });
    const after = await waitForHarnessEvent(second.page, 'PeerMessageReceived', 5_000, undefined, newId);
    expect(after.bytes).toEqual([3, 1]);
    expect(await harnessSendToPeer(second.page, first.connectionId, [9])).toEqual({
      ok: false,
      tag: 'PeerUnavailableError',
    });

    await harnessClose(first.page);
    await harnessClose(second.page);
    await Effect.runPromise(networking.stop());
  }, 25_000);

  it('rejects a P2P send larger than 16 KiB and drops messages when a Peer queue is full', async () => {
    const { origin, networking } = await startAttachedServer();
    const first = await openClient(origin);
    const second = await openClient(origin);
    expect(await harnessJoin(first.page, 'game-1')).toEqual({ ok: true });
    expect(await harnessJoin(second.page, 'game-1')).toEqual({ ok: true });
    await waitForHarnessEvent(first.page, 'PeerOpened', 10_000, undefined, second.connectionId);

    const tooLarge = Array.from({ length: 16 * 1024 + 1 }, () => 1);
    expect(await harnessSendToPeer(first.page, second.connectionId, tooLarge)).toEqual({
      ok: false,
      tag: 'MessageTooLargeError',
    });

    const exact = Array.from({ length: 16 * 1024 }, () => 2);
    expect(await harnessSendToPeer(first.page, second.connectionId, exact)).toEqual({ ok: true });
    await waitForHarnessEvent(second.page, 'PeerMessageReceived', 5_000, undefined, first.connectionId);

    const burst = Array.from({ length: 16 * 1024 }, () => 3);
    const results = await first.page.evaluate(async (payload) => {
      const harness = (
        globalThis as unknown as {
          harness: {
            sendToPeer: (connectionId: string, bytes: ReadonlyArray<number>) => Promise<{ ok: boolean; tag?: string }>;
          };
        }
      ).harness;
      const peerId = (
        (globalThis as { harness?: { events: Array<{ _tag?: string; connectionId?: string }> } }).harness?.events ?? []
      ).find((event) => event._tag === 'PeerOpened')?.connectionId;
      if (peerId === undefined) {
        throw new Error('missing peer');
      }
      const sent: Array<{ ok: boolean; tag?: string }> = [];
      for (let index = 0; index < 12; index += 1) {
        sent.push(await harness.sendToPeer(peerId, payload));
      }
      return sent;
    }, burst);
    expect(results.every((result) => result.ok)).toBe(true);
    await waitForHarnessEventCount(second.page, 'PeerMessageReceived', 2, 5_000);
    const received = (await harnessEvents(second.page)).filter((event) => event._tag === 'PeerMessageReceived');
    expect(received.length).toBeLessThan(13);

    await harnessClose(first.page);
    await harnessClose(second.page);
    await Effect.runPromise(networking.stop());
  }, 20_000);
});
