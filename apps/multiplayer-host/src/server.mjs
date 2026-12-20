import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hostPort = 3003;
const uiUrls = ['http://localhost:3000/', 'http://localhost:3002/'];
const pollIntervalMs = 500;
const readyTimeoutMs = 90_000;
const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

async function waitForUi(url) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < readyTimeoutMs) {
    try {
      const response = await fetch(url, { redirect: 'manual' });
      if (response.status < 500) {
        return;
      }
    } catch {
      // UI client is not accepting connections yet.
    }

    await new Promise((resolve) => {
      setTimeout(resolve, pollIntervalMs);
    });
  }

  throw new Error(`Timed out waiting for ${url}`);
}

async function waitForUiClients() {
  console.log(`Waiting for UI clients at ${uiUrls.join(' and ')}`);
  await Promise.all(uiUrls.map((url) => waitForUi(url)));
}

const indexHtml = await readFile(join(publicDir, 'index.html'));

await waitForUiClients();

const server = createServer((request, response) => {
  if (request.url === '/' || request.url === '/index.html') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(indexHtml);
    return;
  }

  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  response.end('Not found');
});

server.listen(hostPort, () => {
  console.log(`Multiplayer host is running on http://localhost:${hostPort}`);
});
