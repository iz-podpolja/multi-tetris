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

export async function waitForHarnessEvent(
  page: Page,
  tag: string,
  timeoutMs = 5_000,
): Promise<{ readonly _tag: string; readonly connectionId?: string }> {
  await page.waitForFunction(
    (expected) => {
      const harness = (globalThis as { harness?: { events: Array<{ _tag?: string }> } }).harness;
      return harness?.events.some((event) => event._tag === expected) ?? false;
    },
    tag,
    { timeout: timeoutMs },
  );
  const event = await page.evaluate((expected) => {
    const harness = (globalThis as { harness?: { events: Array<{ _tag: string; connectionId?: string }> } }).harness;
    return harness?.events.find((item) => item._tag === expected);
  }, tag);
  if (event === undefined) {
    throw new Error(`missing harness event ${tag}`);
  }
  return event;
}
