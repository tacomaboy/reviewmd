## [1.0.0](https://github.com/example/lumen-router/compare/v0.9.0...v1.0.0) (2024-06-15)

### Features

* **core:** initial stable release with core routing functionality ([#1](https://github.com/example/lumen-router/issues/1)) ([a1b2c3d](https://github.com/example/lumen-router/commit/a1b2c3d))
* **middleware:** add support for named middleware registration ([#3](https://github.com/example/lumen-router/issues/3)) ([e4f5g6h](https://github.com/example/lumen-router/commit/e4f5g6h))
* **tests:** implement comprehensive unit test suite ([#7](https://github.com/example/lumen-router/issues/7)) ([i7j8k9l](https://github.com/example/lumen-router/commit/i7j8k9l))

### BREAKING CHANGES

* **api:** `Router::route()` now requires a closure or controller class name instead of string path ([#2](https://github.com/example/lumen-router/issues/2)) ([m0n1o2p](https://github.com/example/lumen-router/commit/m0n1o2p))

## [0.9.0](https://github.com/example/lumen-router/compare/v0.8.2...v0.9.0) (2024-05-22)

### Features

* **parameters:** add support for optional route parameters with default values ([#12](https://github.com/example/lumen-router/issues/12)) ([q3r4s5t](https://github.com/example/lumen-router/commit/q3r4s5t))
* **prefixes:** implement route group prefix inheritance ([#15](https://github.com/example/lumen-router/issues/15)) ([u6v7w8x](https://github.com/example/lumen-router/commit/u6v7w8x))

## [0.8.2](https://github.com/example/lumen-router/compare/v0.8.1...v0.8.2) (2024-04-18)

### Bug Fixes

* **regex:** correct regex pattern for numeric parameter validation ([#9](https://github.com/example/lumen-router/issues/9)) ([y9z0a1b](https://github.com/example/lumen-router/commit/y9z0a1b))

## [0.8.1](https://github.com/example/lumen-router/compare/v0.8.0...v0.8.1) (2024-03-30)

### Bug Fixes

* **middleware:** fix middleware stack order in nested route groups ([#6](https://github.com/example/lumen-router/issues/6)) ([c2d3e4f](https://github.com/example/lumen-router/commit/c2d3e4f))

## [0.8.0](https://github.com/example/lumen-router/compare/v0.7.5...v0.8.0) (2024-02-14)

### Features

* **responses:** add `Router::json()` and `Router::download()` helpers ([#4](https://github.com/example/lumen-router/issues/4)) ([g5h6i7j](https://github.com/example/lumen-router/commit/g5h6i7j))

### BREAKING CHANGES

* **api:** removed deprecated `Router::getController()` method ([#5](https://github.com/example/lumen-router/issues/5)) ([k8l9m0n](https://github.com/example/lumen-router/commit/k8l9m0n))

## [0.7.5](https://github.com/example/lumen-router/compare/v0.7.4...v0.7.5) (2024-01-20)

### Bug Fixes

* **cache:** resolve cache key collision in route compilation ([#21](https://github.com/example/lumen-router/issues/21)) ([o1p2q3r](https://github.com/example/lumen-router/commit/o1p2q3r))

## [0.7.4](https://github.com/example/lumen-router/compare/v0.7.3...v0.7.4) (2023-12-05)

### Features

* **named-routes:** add `name()` method for route identification ([#18](https://github.com/example/lumen-router/issues/18)) ([s4t5u6v](https://github.com/example/lumen-router/commit/s4t5u6v))

## [0.7.3](https://github.com/example/lumen-router/compare/v0.7.2...v0.7.3) (2023-11-11)

### Bug Fixes

* **redirects:** fix relative URL generation in redirect responses ([#14](https://github.com/example/lumen-router/issues/14)) ([w7x8y9z](https://github.com/example/lumen-router/commit/w7x8y9z))

## [0.7.2](https://github.com/example/lumen-router/compare/v0.7.1...v0.7.2) (2023-10-02)

### Features

* **cors:** add built-in CORS middleware configuration ([#10](https://github.com/example/lumen-router/issues/10)) ([a0b1c2d](https://github.com/example/lumen-router/commit/a0b1c2d))

## [0.7.1](https://github.com/example/lumen-router/compare/v0.7.0...v0.7.1) (2023-09-15)

### Bug Fixes

* **php81:** resolve deprecation warnings for array syntax ([#8](https://github.com/example/lumen-router/issues/8)) ([e3f4g5h](https://github.com/example/lumen-router/commit/e3f4g5h))

## [0.7.0](https://github.com/example/lumen-router/compare/v0.6.9...v0.7.0) (2023-08-20)

### Features

* **async:** introduce experimental async route handling ([#2](https://github.com/example/lumen-router/issues/2)) ([i6j7k8l](https://github.com/example/lumen-router/commit/i6j7k8l))

### BREAKING CHANGES

* **core:** route resolution now requires PSR-7 request/response interfaces ([#3](https://github.com/example/lumen-router/issues/3)) ([m9n0o1p](https://github.com/example/lumen-router/commit/m9n0o1p))