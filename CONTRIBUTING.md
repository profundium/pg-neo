# Contributing to `pg-neo`

Thank you for your interest in contributing to `pg-neo`.

## Prerequisites

- **Node.js**: `>= 20.19.0`
- **pnpm**: `9.12.1` (workspace manager)
- **Docker** (optional): for running PostgreSQL 16–19 integration tests via `docker/docker-compose.yml`

## Local Setup & Verification

```bash
pnpm install
pnpm build       # build all workspace packages (ESM + CJS + .d.mts/.d.cts)
pnpm typecheck   # run TypeScript type checking across workspaces
pnpm test        # run unit tests (Vitest)
pnpm lint        # check formatting and lint rules with Biome
pnpm docs:build  # build the VitePress documentation site
```

Run `pnpm format` before committing if Biome reports formatting differences.

## Commit Messages & Releases

This repository uses [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `perf:`, `docs:`, `chore:`) with `release-please` for automated changelog generation and npm provenance releases.

## Performance Changes

Changes touching wire framing, decoders, pooling, or pipelining should include before/after benchmark numbers generated with:

```bash
pnpm build && npm --prefix benchmarks install --no-package-lock && node --disallow-code-generation-from-strings benchmarks/run.mjs --rounds 15 --duration 800 --warmup 300
```
