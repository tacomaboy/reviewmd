<p align="center">
  <img src="https://example.com/tidewatch-logo.png" alt="TideWatch Logo" width="200"/>
  <br/>
  <a href="https://github.com/tidewatch/tidewatch/releases"><img src="https://img.shields.io/github/v/release/tidewatch/tidewatch?color=blue&label=Latest" alt="Release"/></a>
  <a href="https://github.com/tidewatch/tidewatch/actions"><img src="https://img.shields.io/github/actions/workflow/status/tidewatch/tidewatch/ci.yml?branch=main&label=Build" alt="CI"/></a>
  <a href="https://github.com/tidewatch/tidewatch/blob/main/LICENSE"><img src="https://img.shields.io/github/license/tidewatch/tidewatch?color=green" alt="License"/></a>
</p>

# TideWatch

A lightweight, cross-platform file-sync daemon that keeps directories in sync across local and remote systems—without the bloat.

TideWatch monitors directories for changes and automatically synchronizes files using efficient delta encoding and optional compression. Perfect for dev environments, backup scripts, or lightweight CI/CD pipelines.

## Table of Contents

- [Installation](#installation)
- [Usage](#usage)
- [Configuration](#configuration)
- [Roadmap](#roadmap)
- [License](#license)

## Installation

```sh
# Via Homebrew (macOS/Linux)
brew install tidewatch/tap/tidewatch

# Via Cargo (Rust toolchain required)
cargo install tidewatch

# Prebuilt binaries
curl -L https://github.com/tidewatch/tidewatch/releases/latest/download/tidewatch-x86_64-unknown-linux-gnu.tar.gz | tar -xzf -
sudo mv tidewatch /usr/local/bin/
```

## Usage

| Flag | Description | Default |
|:-----|:------------|:--------|
| `-c`, `--config <FILE>` | Path to TOML config file | `~/.config/tidewatch/config.toml` |
| `-s`, `--source <DIR>` | Source directory to sync | *required* |
| `-d`, `--dest <DIR>` | Destination directory | *required* |
| `-r`, `--remote <URL>` | Remote endpoint (e.g., `ssh://host:/path`) | *none* |
| `-f`, `--freq <SECS>` | Polling interval (seconds) | `2` |
| `--dry-run` | Show what would be synced without changes | `false` |
| `-v`, `--verbose` | Enable verbose logging | `false` |
| `-q`, `--quiet` | Suppress non-error output | `false` |

> [!NOTE]  
> TideWatch uses inode-level change detection to minimize I/O overhead. It does *not* scan file contents unless `--force-check` is enabled.

> [!WARNING]  
> Syncing to a non-empty destination may overwrite existing files. Use `--dry-run` first to preview changes.

<details>
<summary>Example config.toml</summary>

```toml
# ~/.config/tidewatch/config.toml
source = "/home/user/project/src"
dest   = "/home/user/project/build"
remote = "rsync://backup.example.com:/data/project"

[polling]
interval = 3
follow_symlinks = true

[compression]
algorithm = "zstd"
level = 3

[filters]
ignore = [
  "*.tmp",
  ".git/",
  "node_modules/",
]
```
</details>

## Roadmap

- [x] Core sync engine with delta encoding
- [x] SSH and rsync remote support
- [ ] Web UI for monitoring (v0.5)
- [ ] End-to-end encryption (v0.6)
- [ ] Kubernetes operator (v1.0)
- [ ] WebDAV backend (v1.2)

## License

This project is licensed under the MIT License — see the [LICENSE](https://github.com/tidewatch/tidewatch/blob/main/LICENSE) file for details.

[^1]: TideWatch stands for *Time-Insensitive, Delta-Encoded, Watchful Sync Tool*  
[^2]: For support, open an issue at [tidewatch/tidewatch#issues](https://github.com/tidewatch/tidewatch/issues)