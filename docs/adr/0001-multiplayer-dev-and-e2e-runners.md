# Multiplayer runners use two UI processes and an iframe host

Local multiplayer needs one game server and two isolated UI clients, both for manual smoke-testing and for later browser e2e. We run two Next.js processes on ports 3000 and 3002, keep the server on 3001, and serve a static iframe page on 3003 that embeds both clients at `/`. Local work uses `pnpm multiplayer` with two `next dev` servers; e2e uses `pnpm multiplayer:e2e` with one production build and two `next start` servers. `pnpm dev` stays the single-UI loop.

Next.js 16 takes an exclusive lock on each `distDir`, so two `next dev` processes cannot share `.next`. Local multiplayer therefore writes `.next-player-1` and `.next-player-2`. Production `next start` does not take that lock, so e2e builds once into `.next-e2e` and both start processes share it, leaving the normal `.next` output alone.

## Considered Options

- One Next.js process with two browser sessions or iframes. Rejected because the two clients would share one process and origin, which is a weaker stand-in for two real players.
- Two `next dev` processes sharing `.next`. Rejected because Next.js 16 refuses the second process.
- Two production builds for e2e, one per player directory. Rejected because `next start` can share one build, and a second build adds time without extra isolation.
- Playwright with two browser contexts and no iframe page. Deferred: the iframe host is the shared smoke-test and e2e entry point; Playwright itself is a later task.

## Consequences

- `pnpm multiplayer` and `pnpm multiplayer:e2e` bind the same ports, so only one of them can run at a time, and neither can run alongside `pnpm dev`.
- The iframe host waits until both UI clients respond before listening on 3003. It does not wait on the game server until the UI actually connects.
- Turbo persistent tasks cannot depend on other persistent tasks, so the host task uses `with` to start the server and both UI clients together.
