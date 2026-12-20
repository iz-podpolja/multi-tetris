# multi-tetris

pnpm + Turbo monorepo.

## Editor

Open `multi-tetris.code-workspace` in VS Code or Cursor. After adding a package under `apps/` or `packages/`, run:

```bash
pnpm sync:editor-workspace
```

`pnpm lint` fails if the editor workspace file is stale.

## Commands

```bash
pnpm install
pnpm dev
pnpm multiplayer
pnpm multiplayer:e2e
pnpm build
pnpm test
pnpm lint
pnpm format
```

## Multiplayer runners

`pnpm dev` starts a single UI on [http://localhost:3000](http://localhost:3000) and the game server on [http://localhost:3001](http://localhost:3001).

For two UI clients against one server:

- `pnpm multiplayer` starts two `next dev` servers for local clicking.
- `pnpm multiplayer:e2e` builds the UI once, then starts two `next start` servers.

Both commands use the same ports:

- Player 1 UI: [http://localhost:3000/](http://localhost:3000/)
- Player 2 UI: [http://localhost:3002/](http://localhost:3002/)
- Game server: [http://localhost:3001](http://localhost:3001)
- Iframe host: [http://localhost:3003](http://localhost:3003)

Open the iframe host to see both clients side by side. Only one of `pnpm dev`, `pnpm multiplayer`, or `pnpm multiplayer:e2e` can run at a time.
