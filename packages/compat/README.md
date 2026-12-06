# @pg-neo/compat

`node-postgres` (`pg` v8) compatibility layer built on top of [`pg-neo`](https://www.npmjs.com/package/pg-neo).

Supports `Client`, `Pool`, `Cursor`, `QueryStream`, `TypeOverrides`, `Submittable`, and `defaults` across dual ESM/CJS entrypoints (`.`, `./pool`, `./cursor`, `./stream`, `./types`).

## Install

```bash
pnpm add @pg-neo/compat
```

## Documentation

- Compatibility overview: https://profundium.github.io/pg-neo/docs/compat/overview
- Migrating from `pg` v8: https://profundium.github.io/pg-neo/docs/migration/from-pg
- Main package: [`pg-neo`](https://github.com/profundium/pg-neo)
