## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in `iz-podpolja/multi-tetris`. See `docs/agents/issue-tracker.md`.

### Triage labels

Five default roles: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Editor workspace

Open this repo with `multi-tetris.code-workspace`. After adding a package under `apps/` or `packages/`, run `pnpm sync:editor-workspace`. `pnpm lint` fails if that file is stale.
