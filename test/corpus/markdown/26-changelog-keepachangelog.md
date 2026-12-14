# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [12.0.0] - 2024-06-15
### Added
- Support for Node.js 20+ as minimum runtime
- New `QuillStack.createAsync()` method for deferred initialization

### Changed
- Refactored core engine to use `async`/`await` internally
- Updated bundled dependencies to latest stable versions

### Fixed
- Race condition in `QuillStack.flush()` during concurrent writes [#1142](https://github.com/example/quillstack/issues/1142)

## [11.4.2] - 2024-05-22
### Fixed
- Memory leak in `StreamProcessor` when handling large payloads

## [11.4.1] - 2024-05-18
### Fixed
- Incorrect error message when `config.path` is missing

## [11.4.0] - 2024-05-10
### Added
- `QuillStack.on('drain')` event for backpressure handling

### Changed
- Improved throughput by 18% for batch operations

## [11.3.0] - 2024-04-28
### Added
- `QuillStack.isReady` property to check initialization state

### Fixed
- Typo in `QuillStack.write()` documentation example

## [11.2.1] - 2024-04-15
### Fixed
- Regression where `QuillStack.read()` returned stale data after `flush()`

## [11.2.0] - 2024-04-02
### Added
- `QuillStack.clearCache()` method for manual cache invalidation

### Changed
- Default cache TTL reduced from 30s to 10s for better consistency

## [11.1.0] - 2024-03-18
### Added
- Support for custom serializers via `QuillStack.setSerializer()`

### Fixed
- Incorrect handling of `null` values in `QuillStack.patch()` [#987](https://github.com/example/quillstack/issues/987)

## [11.0.0] - 2024-02-29
### Added
- Full TypeScript support with bundled type definitions
- `QuillStack.metrics` object for runtime statistics

### Changed
- **Breaking**: Removed legacy `QuillStack.v1Compatibility` flag
- **Breaking**: Renamed `QuillStack.update()` to `QuillStack.patch()`

### Removed
- ~~`QuillStack.v1Compatibility`~~

## [10.5.3] - 2024-02-10
### Fixed
- Edge case where `QuillStack.read()` could return partial data during compaction

## [10.5.2] - 2024-01-25
### Fixed
- Incorrect handling of `undefined` keys in `QuillStack.write()`

## [10.5.1] - 2024-01-12
### Fixed
- Memory leak in `QuillStack.Compactor` under high write volume

[1.2.0]: https://github.com/example/quillstack/compare/v1.1.0...v1.2.0
[12.0.0]: https://github.com/example/quillstack/compare/v11.4.2...v12.0.0
[11.4.2]: https://github.com/example/quillstack/compare/v11.4.1...v11.4.2
[11.4.1]: https://github.com/example/quillstack/compare/v11.4.0...v11.4.1
