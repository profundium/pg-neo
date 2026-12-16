# Changelog

## [0.1.4](https://github.com/profundium/pg-neo/compare/v0.1.3...v0.1.4) (2026-12-16)


### Bug Fixes

* resolve binaryMode abort/cache/multi-statement, codecs, redaction, and pool handoff bugs ([#8](https://github.com/profundium/pg-neo/issues/8)) ([1155e4e](https://github.com/profundium/pg-neo/commit/1155e4eb8bf0dfb4ae01226ff94a3c90acc85e0f))

## [0.1.3](https://github.com/profundium/pg-neo/compare/v0.1.2...v0.1.3) (2026-12-14)


### Documentation

* add comparison tables, OG metadata, examples, and community files ([#6](https://github.com/profundium/pg-neo/issues/6)) ([5a97985](https://github.com/profundium/pg-neo/commit/5a9798551278e5877b16dd501b5adcb8e9093038))

## [0.1.2](https://github.com/profundium/pg-neo/compare/v0.1.1...v0.1.2) (2026-12-13)


### Performance Improvements

* protocol, decoder, and pooling speedups with PG 16-19 verification ([#4](https://github.com/profundium/pg-neo/issues/4)) ([641ae87](https://github.com/profundium/pg-neo/commit/641ae87574d3dc31c74a187e25e6936ee20c18ed))

## [0.1.1](https://github.com/profundium/pg-neo/compare/v0.1.0...v0.1.1) (2026-12-07)


### Features

* initial pg-neo release ([b275542](https://github.com/profundium/pg-neo/commit/b27554258925997673c62ed19754178fe9238bba))


### Bug Fixes

* **build:** use native tsdown config loader for Node 20 compatibility ([51887ba](https://github.com/profundium/pg-neo/commit/51887ba54c3d35b2fa0fb14b3e826bbd51909e6d))
* **ci:** rename internal pg-next paths to pg-neo and fix CI/docs workflows ([b865e00](https://github.com/profundium/pg-neo/commit/b865e00e634692e728dff911492add24bac697bb))
* **ci:** test on Node 22 and 24 LTS (tsdown/vitest require Node &gt;= 22) ([5c645b5](https://github.com/profundium/pg-neo/commit/5c645b5932730e31aab997db3b88cc4e0acf1d39))


### Documentation

* translate ARCHITECTURE.md to English and remove Cyrillic test literals ([#2](https://github.com/profundium/pg-neo/issues/2)) ([d2e14df](https://github.com/profundium/pg-neo/commit/d2e14dfc5e93f894d713dda4848dbc42d4b81382))
