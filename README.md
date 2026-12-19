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
pnpm build
pnpm test
pnpm lint
pnpm format
```
