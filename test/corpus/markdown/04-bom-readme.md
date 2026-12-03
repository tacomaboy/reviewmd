# tidyfiles

A lightweight CLI tool for organizing files by type, date, or custom rules—without moving or deleting anything. Perfect for previewing cleanup strategies before applying them.

## Installation

```bash
# Via Homebrew (macOS/Linux)
brew install tidyfiles/tap/tidyfiles

# Via Cargo (Rust toolchain required)
cargo install tidyfiles-cli

# Binary download (Linux/macOS/Windows)
curl -fsSL https://tidyfiles.dev/install.sh | sh
```

## Usage

```bash
tidyfiles [OPTIONS] <PATH>
```

### Options

| Flag | Description |
|------|-------------|
| `-n`, `--dry-run` | Show what would be renamed without making changes |
| `-r`, `--recursive` | Process subdirectories |
| `-t`, --type | Group by file extension (e.g., `jpg`, `pdf`) |
| `-d`, `--date` | Group by year-month (e.g., `2024-06`) |
| `--custom "pattern"` | Group using a custom regex (e.g., `^IMG_\d+\.jpg$`) |
| `-o`, `--output-dir` | Specify output directory for organized structure |

### Examples

Preview how files would be grouped by type:
```bash
tidyfiles ~/Downloads --type --dry-run
```

Organize by date into a new folder:
```bash
tidyfiles ./photos --date --output-dir ./organized-photos
```

Apply custom rules (e.g., rename all `report_*.pdf` → `archives/`):
```bash
tidyfiles . --custom "report_.*\.pdf$" --output-dir ./archives
```

> **Note**: `tidyfiles` never overwrites existing files—it appends a counter suffix (e.g., `file_1.txt`). Always use `--dry-run` first!
