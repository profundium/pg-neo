# Архитектура `pg-neo` (`v0.1.0`)

Цель проекта — PostgreSQL-драйвер на TypeScript, решающий ограничения `node-postgres` (`pg` v8), поддерживающий binary-протокол, `AbortSignal`/`CancelRequest`, protocol `3.2`, `tx()` с savepoints, auto-prepare LRU, multi-host/RW-routing, `AsyncDisposable` и слой совместимости с `pg` v8 (включая Drizzle, Kysely, Knex, `pg-cursor`, `pg-query-stream`, `pg-copy-streams`).

## 1. Зафиксированные решения

| Область                     | Решение                                                                                                                                                                                                                                                                                                                          |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Репо и пакеты**           | Монорепо (`pnpm` workspaces), 5 пакетов: `@pg-neo/protocol`, `@pg-neo/types`, `@pg-neo/connection-string`, `pg-neo` (subpath exports `.`, `./pool`, `./protocol`, `./types`, `./connection-string`, `./cursor`, `./stream`, `./errors`) и `@pg-neo/compat`.                                                                      |
| **Рантайм и тулинг**        | Node `>= 20.19.0`, dual ESM + CJS, типы `.d.mts`/`.d.cts`, `tsdown` + `tsc --noEmit`, `vitest`, `biome`. Без `pg-native`, `process.domain` и legacy callback-экзотики.                                                                                                                                                           |
| **Дефолты совместимости**   | В `@pg-neo/compat` совместимы с `pg` v8 (`int8`/`numeric` -> `string`, `text` mode по умолчанию, `require('@pg-neo/compat')` — совместимый объект). Пресет `types: 'modern'` включает `BigInt` и UTC `Date`; `sslmode` следует libpq-семантике.                                                                                  |
| **Hot path vs Submittable** | State-machine на hot path (без EventEmitter-слушателей на сокет и без `new Function` codegen). Встроенные `Cursor`/`QueryStream` (`AsyncIterable` + `Symbol.asyncDispose`) + `CompatWireConnection` / `submitSubmittable` для сторонних `pg-cursor`/`pg-query-stream`/`pg-copy-streams`.                                         |
| **Auto-prepare и Poolers**  | Включён по умолчанию с bounded LRU (`max: 256`), инвалидацией при `0A000` и авто-fallback на unnamed при `26000`/`42P05` (PgBouncer) + явный `prepare: false`.                                                                                                                                                                   |
| **Граница `v0.1.0`**        | **v0.1.0**: wire protocol (binary + 3.2), локальный `TypeRegistry`, `AbortSignal`/`CancelRequest`/`AsyncDisposable`, `Pool`/`tx()`/failover/RW-routing, auto-prepare/pipelining/backpressure/budgets, `@pg-neo/compat`.<br>**Будущие релизы**: `sql` tagged templates, `LISTEN/NOTIFY` и `COPY` async-стримы с переподключением. |

## 2. Слои и пакеты

```
Compat Layer (@pg-neo/compat): Client, Pool, Query, Cursor, QueryStream, CompatWireConnection / submitSubmittable
  └── Pool & Routing (pg-neo): O(1) WaitQueue, LIFO/FIFO Idle, Direct Handoff, min/max, maxLifetime, Dirty-Tx Guard, ClusterPool
        └── Core Engine (pg-neo): Connection State Machine, Pipeline, Backpressure, Result Budgets, AbortSignal + CancelRequest, Auto-Prepare LRU, Native Crypto & ALPN TLS
              ├── @pg-neo/protocol: Chunked FrameReader, BorrowedDataRow, MessageEncoder, Binary & Text, v3.0/v3.2
              ├── @pg-neo/types: Immutable TypeRegistry, pg8/modern presets, DataView Binary & Text Codecs
              └── @pg-neo/connection-string: libpq Multi-Host URI, IPv6, Unix Sockets, Strict sslmode
```

## 3. Структура реализации

- **Phase 0 — Bootstrap**: `pnpm` workspaces, `tsconfig.base.json`, `tsdown`, `vitest`, `biome`, `docker/docker-compose.yml`.
- **Phase 1 — `@pg-neo/connection-string` + `@pg-neo/protocol`**: парсер URI, `FrameReader`, `BorrowedDataRow`, `MessageEncoder`, binary & text `DataRow`, protocol 3.0/3.2, `DatabaseError`/`ProtocolError`, unit + fragmentation тесты.
- **Phase 2 — `@pg-neo/types`**: `TypeRegistry`, пресеты `pg8` и `modern`, binary+text кодеки, массивы, `encodeQueryParam`, round-trip тесты.
- **Phase 3 — `pg-neo` Core Engine**: transport + SCRAM-SHA-256(-PLUS) + ALPN TLS + multi-host, state-machine `Connection`, `AbortSignal` + `CancelRequest`, auto-prepare LRU + `0A000` invalidation + PgBouncer fallback, pipelining, backpressure, result budgets, иерархия ошибок.
- **Phase 4 — `pg-neo` Pool, `tx()` & Routing**: O(1) `WaitQueue`, direct handoff, `min`/`max`, `maxLifetime`, dirty-tx guard, health-check, `tx()` + savepoints + retry, `ClusterPool`, `Symbol.asyncDispose`.
- **Phase 5 — `@pg-neo/compat` & Live Verification**: compat-фасад `Client`/`Pool`, `Cursor`/`QueryStream`, `CompatWireConnection`, проверка на PostgreSQL 16/18, PgBouncer и ORM (Drizzle, Kysely, Knex).
- **Phase 6 — Docs**: `README.md`, `MIGRATION.md` и сайт документации VitePress.
