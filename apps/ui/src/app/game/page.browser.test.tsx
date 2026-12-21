import { describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import GamePage from './page';
import '../globals.css';

function trackNetwork() {
  const requests: Array<string> = [];
  const originalFetch = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return originalFetch(input, init);
  }) as typeof window.fetch;

  const OriginalWebSocket = window.WebSocket;
  window.WebSocket = class extends OriginalWebSocket {
    constructor(url: string | URL, protocols?: string | Array<string>) {
      requests.push(String(url));
      super(url, protocols);
    }
  };

  return {
    requests,
    restore() {
      window.fetch = originalFetch;
      window.WebSocket = OriginalWebSocket;
    },
  };
}

describe('GamePage client-only play', () => {
  it('starts, plays, tops out, and restarts without a game server', async () => {
    const network = trackNetwork();
    try {
      const screen = await render(<GamePage />);

      await expect.element(screen.getByRole('heading', { name: 'Multi Tetris' })).toBeVisible();
      await expect.element(screen.getByText('Score: 0')).toBeVisible();
      await expect.element(screen.getByText('Level: 1')).toBeVisible();
      await expect.element(screen.getByText('Lines: 0')).toBeVisible();
      await expect.element(screen.getByText('Next')).toBeVisible();
      await expect.element(screen.getByText('Game over')).not.toBeInTheDocument();

      const canvases = screen.container.querySelectorAll('canvas');
      expect(canvases.length).toBe(2);
      for (const canvas of canvases) {
        expect(canvas.width).toBeGreaterThan(0);
        expect(canvas.height).toBeGreaterThan(0);
        expect(canvas.getContext('webgl2') ?? canvas.getContext('webgl')).toBeTruthy();
      }

      await userEvent.keyboard('{ArrowLeft}');
      await userEvent.keyboard('{ArrowRight}');
      await userEvent.keyboard('{ArrowUp}');
      await userEvent.keyboard('z');
      await userEvent.keyboard('x');

      await userEvent.keyboard('{ArrowDown>}');
      await expect.element(screen.getByText('Game over'), { timeout: 45_000 }).toBeVisible();
      await userEvent.keyboard('{/ArrowDown}');
      await expect.element(screen.getByRole('button', { name: 'Restart' })).toBeVisible();

      await screen.getByRole('button', { name: 'Restart' }).click();
      await expect.element(screen.getByText('Game over')).not.toBeInTheDocument();
      await expect.element(screen.getByText('Score: 0')).toBeVisible();
      await expect.element(screen.getByText('Level: 1')).toBeVisible();
      await expect.element(screen.getByText('Lines: 0')).toBeVisible();

      expect(network.requests).toEqual([]);
    } finally {
      network.restore();
    }
  }, 60_000);
});
