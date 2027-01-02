import type { Server } from 'node:http';
import { Effect, Option, Stream } from 'effect';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  AdapterError,
  createMemoryStore,
  createNetworkingServer,
  type NetworkingServerEvent,
  type NetworkingStore,
} from './server';
import {
  bundleBrowserHarness,
  closeServer,
  createHostServer,
  harnessClose,
  harnessEvents,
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

describe('WebSocket Connection', () => {
  const servers: Array<Server> = [];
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
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    return { port, origin, networking, page };
  }

  it('keeps host HTTP routes working after networking starts and after it stops', async () => {
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
    });

    await Effect.runPromise(networking.start());
    const during = await fetch(`http://127.0.0.1:${port}/health`);
    expect(during.status).toBe(200);
    expect(await during.text()).toBe('ok');

    await Effect.runPromise(networking.stop());
    expect(httpServer.listening).toBe(true);
    const after = await fetch(`http://127.0.0.1:${port}/health`);
    expect(after.status).toBe(200);
    expect(await after.text()).toBe('ok');
  });

  it('connects a browser over WebSocket and reports the Connection on both sides', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');

    await page.evaluate((url) => {
      (
        globalThis as unknown as {
          harness: { create: (options: { url: string }) => void };
        }
      ).harness.create({ url });
    }, origin);
    const connected = page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { connect: () => Promise<{ ok: boolean }> };
        }
      ).harness.connect(),
    );

    const clientEvent = await waitForHarnessEvent(page, 'Connected');
    const serverEvent = await opened;
    expect(await connected).toEqual({ ok: true });
    expect(clientEvent.connectionId).toEqual(expect.any(String));
    expect(clientEvent.connectionId).not.toBe('');
    expect(serverEvent).toMatchObject({
      _tag: 'ConnectionOpened',
      connectionId: clientEvent.connectionId,
    });

    await page.close();
  });

  it('closes the client, reports ConnectionClosed, and leaves the client closed', async () => {
    const { origin, networking, page } = await startAttachedServer();
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');

    await page.evaluate((url) => {
      (
        globalThis as unknown as {
          harness: { create: (options: { url: string }) => void };
        }
      ).harness.create({ url });
    }, origin);
    await page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { connect: () => Promise<{ ok: boolean }> };
        }
      ).harness.connect(),
    );
    const openedEvent = await opened;
    const closed = waitForServerEvent(networking.events, 'ConnectionClosed');

    await page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { close: () => Promise<void> };
        }
      ).harness.close(),
    );
    expect(await closed).toMatchObject({
      _tag: 'ConnectionClosed',
      connectionId: openedEvent._tag === 'ConnectionOpened' ? openedEvent.connectionId : '',
    });

    const reconnect = await page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { connect: () => Promise<{ ok: boolean; tag?: string }> };
        }
      ).harness.connect(),
    );
    expect(reconnect).toEqual({ ok: false, tag: 'ConnectError', reason: 'closed' });

    const openedAgain = waitForServerEvent(networking.events, 'ConnectionOpened', '300 millis');
    await expect(openedAgain).rejects.toThrow();

    await page.close();
  }, 15_000);

  it('fails the first connect with ConnectError and does not retry', async () => {
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
    });
    const page = await openHarness(browser, origin);

    await page.evaluate((url) => {
      (
        globalThis as unknown as {
          harness: { create: (options: { url: string }) => void };
        }
      ).harness.create({ url });
    }, origin);
    const result = await page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { connect: () => Promise<{ ok: boolean; tag?: string }> };
        }
      ).harness.connect(),
    );
    expect(result).toEqual({ ok: false, tag: 'ConnectError', reason: 'failed' });

    await Effect.runPromise(networking.start());
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened', '400 millis');
    await expect(opened).rejects.toThrow();

    await Effect.runPromise(networking.stop());
    await page.close();
  }, 15_000);

  it('accepts a matching Origin hostname and ignores ports', async () => {
    const { port, networking } = await startAttachedServer();
    const uiServer = createHostServer(harnessSource);
    servers.push(uiServer);
    const uiPort = await listen(uiServer);
    const page = await openHarness(browser, `http://127.0.0.1:${uiPort}`);
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');

    await page.evaluate((url) => {
      (
        globalThis as unknown as {
          harness: { create: (options: { url: string }) => void };
        }
      ).harness.create({ url });
    }, `http://127.0.0.1:${port}`);
    const connected = page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { connect: () => Promise<{ ok: boolean }> };
        }
      ).harness.connect(),
    );

    const clientEvent = await waitForHarnessEvent(page, 'Connected');
    await opened;
    expect(await connected).toEqual({ ok: true });
    expect(clientEvent.connectionId).toEqual(expect.any(String));

    await page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { close: () => Promise<void> };
        }
      ).harness.close(),
    );
    await page.close();
  });

  it('refuses a missing Origin and a mismatched Origin before a Connection exists', async () => {
    const { port, networking } = await startAttachedServer();

    const missingOrigin = await new Promise<'refused' | 'opened'>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/networking`, { origin: undefined });
      socket.once('open', () => {
        socket.close();
        resolve('opened');
      });
      socket.once('unexpected-response', () => {
        resolve('refused');
      });
      socket.once('error', () => {
        resolve('refused');
      });
    });
    expect(missingOrigin).toBe('refused');

    const uiServer = createHostServer(harnessSource);
    servers.push(uiServer);
    const uiPort = await listen(uiServer, 'localhost');
    const page = await openHarness(browser, `http://localhost:${uiPort}`);
    await page.evaluate((url) => {
      (
        globalThis as unknown as {
          harness: { create: (options: { url: string }) => void };
        }
      ).harness.create({ url });
    }, `http://127.0.0.1:${port}`);
    const mismatched = await page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { connect: () => Promise<{ ok: boolean; tag?: string }> };
        }
      ).harness.connect(),
    );
    expect(mismatched).toEqual({ ok: false, tag: 'ConnectError', reason: 'failed' });

    const opened = waitForServerEvent(networking.events, 'ConnectionOpened', '400 millis');
    await expect(opened).rejects.toThrow();

    await page.close();
  }, 15_000);

  it('accepts a matching IPv6 Origin hostname', async () => {
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer, '::1');
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
    });
    await Effect.runPromise(networking.start());

    const opened = await new Promise<'refused' | 'opened'>((resolve) => {
      const socket = new WebSocket(`ws://[::1]:${port}/networking`, {
        origin: `http://[::1]:${port + 1}`,
      });
      socket.once('open', () => {
        socket.close();
        resolve('opened');
      });
      socket.once('unexpected-response', () => {
        resolve('refused');
      });
      socket.once('error', () => {
        resolve('refused');
      });
    });
    expect(opened).toBe('opened');

    await Effect.runPromise(networking.stop());
  });

  it('lets the host replace the Origin check', async () => {
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
      checkOrigin: (origin) => origin === 'http://allowed.example',
    });
    await Effect.runPromise(networking.start());

    const refused = await new Promise<'refused' | 'opened'>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/networking`, {
        origin: `http://127.0.0.1:${port}`,
      });
      socket.once('open', () => {
        socket.close();
        resolve('opened');
      });
      socket.once('unexpected-response', () => {
        resolve('refused');
      });
      socket.once('error', () => {
        resolve('refused');
      });
    });
    expect(refused).toBe('refused');

    const accepted = await new Promise<'refused' | 'opened'>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/networking`, {
        origin: 'http://allowed.example',
      });
      socket.once('open', () => {
        resolve('opened');
      });
      socket.once('unexpected-response', () => {
        resolve('refused');
      });
      socket.once('error', () => {
        resolve('refused');
      });
    });
    expect(accepted).toBe('opened');

    await Effect.runPromise(networking.stop());
  });

  it('uses a path override on both the client and the server', async () => {
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const origin = `http://127.0.0.1:${port}`;
    const networking = createNetworkingServer({
      httpServer,
      path: '/custom-net',
      authorizeJoin: () => true,
    });
    await Effect.runPromise(networking.start());
    const page = await openHarness(browser, origin);
    const opened = waitForServerEvent(networking.events, 'ConnectionOpened');

    await page.evaluate((url) => {
      (
        globalThis as unknown as {
          harness: { create: (options: { url: string; path?: string }) => void };
        }
      ).harness.create({ url, path: '/custom-net' });
    }, origin);
    const connected = page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { connect: () => Promise<{ ok: boolean }> };
        }
      ).harness.connect(),
    );

    await waitForHarnessEvent(page, 'Connected');
    await opened;
    expect(await connected).toEqual({ ok: true });

    const health = await fetch(`${origin}/health`);
    expect(await health.text()).toBe('ok');

    await page.evaluate(() =>
      (
        globalThis as unknown as {
          harness: { close: () => Promise<void> };
        }
      ).harness.close(),
    );
    await Effect.runPromise(networking.stop());
    await page.close();
  });

  it('opens one Connection when connect is called twice at the same time', async () => {
    const { origin, networking, page } = await startAttachedServer();
    await page.evaluate((url) => {
      (
        globalThis as unknown as {
          harness: { create: (options: { url: string }) => void };
        }
      ).harness.create({ url });
    }, origin);

    const opened: Array<string> = [];
    Effect.runFork(
      Stream.runForEach(networking.events, (event) =>
        Effect.sync(() => {
          if (event._tag === 'ConnectionOpened') {
            opened.push(event.connectionId);
          }
        }),
      ),
    );

    const results = await page.evaluate(() =>
      Promise.all([
        (
          globalThis as unknown as {
            harness: { connect: () => Promise<{ ok: boolean }> };
          }
        ).harness.connect(),
        (
          globalThis as unknown as {
            harness: { connect: () => Promise<{ ok: boolean }> };
          }
        ).harness.connect(),
      ]),
    );
    await waitForHarnessEvent(page, 'Connected');
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });

    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(opened).toHaveLength(1);

    await harnessClose(page);
    await Effect.runPromise(networking.stop());
  });

  it('stays closed when close runs while connect is still opening a transport', async () => {
    const { origin, networking, page } = await startAttachedServer();
    await page.routeWebSocket(/.*/, (ws) => {
      void ws.close();
    });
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
          harness: { connect: () => Promise<{ ok: boolean; tag?: string }> };
        }
      ).harness.connect(),
    );
    await page.waitForRequest(
      (request) => request.method() === 'POST' && new URL(request.url()).pathname === '/networking',
    );
    await harnessClose(page);
    releaseOpen?.();
    const result = await connecting;
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });

    expect(result.ok).toBe(false);
    expect((await harnessEvents(page)).some((event) => event._tag === 'Connected')).toBe(false);
    expect(await harnessSend(page, [1])).toEqual({ ok: false, tag: 'NotConnectedError' });

    await Effect.runPromise(networking.stop());
  }, 15_000);

  it('restores host HTTP routes after a stop that fails on the store', async () => {
    const httpServer = createHostServer(harnessSource);
    servers.push(httpServer);
    const port = await listen(httpServer);
    const inner = createMemoryStore();
    let failRelease = true;
    const store: NetworkingStore = {
      ...inner,
      releaseLease: (processId) => {
        if (failRelease) {
          failRelease = false;
          return Effect.fail(new AdapterError({ adapter: 'store', reason: 'unavailable' }));
        }
        return inner.releaseLease(processId);
      },
    };
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
      store,
    });

    await Effect.runPromise(networking.start());
    const stopError = await Effect.runPromise(Effect.flip(networking.stop()));
    expect(stopError).toBeInstanceOf(AdapterError);

    await Effect.runPromise(networking.start());
    await Effect.runPromise(networking.stop());
    const after = await fetch(`http://127.0.0.1:${port}/health`);
    expect(after.status).toBe(200);
    expect(await after.text()).toBe('ok');
  });

  it('keeps an always-answering host listener working on the shared port', async () => {
    const httpServer = createHostServer(harnessSource, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(req.url === '/health' ? 'ok' : 'host');
      return true;
    });
    servers.push(httpServer);
    const port = await listen(httpServer);
    const networking = createNetworkingServer({
      httpServer,
      authorizeJoin: () => true,
    });

    await Effect.runPromise(networking.start());
    const during = await fetch(`http://127.0.0.1:${port}/health`);
    expect(during.status).toBe(200);
    expect(await during.text()).toBe('ok');

    await Effect.runPromise(networking.stop());
    expect(httpServer.listening).toBe(true);
    const after = await fetch(`http://127.0.0.1:${port}/health`);
    expect(await after.text()).toBe('ok');
  });
});
