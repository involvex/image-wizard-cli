# AGENTS.md

This file provides guidance to AI agents working with this codebase.

## Project Overview

Image Wizard CLI is a command-line tool for generating AI images using Microsoft's Bing DALL-E 3 service. The stack is TypeScript-only:

- **CLI (TypeScript/Node.js)**: Commander.js and @clack/prompts in `src/index.ts`
- **Bing provider**: native `fetch` client in `src/providers/bing.ts`
- **Post-processing**: `src/post.ts` uses sharp (magenta→alpha, trim, nearest downscale, ≤32 palette)
- **Optional asset check**: `scripts/check-assets.py` (Pillow) for alpha / size / palette validation

## Useful Commands

### Development

```bash
# Run in development mode with hot reload (via bun)
bun run dev "A test prompt"

# Build for production (outputs to dist/index.js)
bun run build
```

### Code Quality

```bash
# Format code with Prettier
bun run format

# Lint TypeScript files
bun run lint

# Auto-fix linting issues
bun run lint:fix

# Type check with TypeScript
bun run typecheck
```

**Note:** The `prebuild` and `pretest` hooks automatically run `format`, `lint:fix`, and `typecheck`.

### Testing

```bash
# Run tests (local pretest formats/lints)
bun test

# CI-friendly tests (no mutating pretest)
bun run test:ci
```

### Running the Built CLI

```bash
# Run the built version
bun run start
# or
./dist/index.js "prompt"
```

### Installing Dependencies

```bash
# Install all dependencies
bun install
```

### Publishing

```bash
# Pre-publish hook runs build automatically
bun run prepublishOnly
```

## Technologies

### Runtime & Language

- **Runtime**: Node.js 18+ or Bun (ES modules)
- **Language**: TypeScript 5.9+ (target ESNext)
- **Module System**: ES modules (`"type": "module"`)

### Core Dependencies

| Package          | Version | Purpose                                 |
| ---------------- | ------- | --------------------------------------- |
| `@clack/prompts` | 1.0.0   | Beautiful interactive CLI prompts       |
| `commander`      | 14.0.3  | CLI command parsing and help generation |
| `conf`           | 15.0.2  | Cross-platform configuration storage    |
| `sharp`          | 0.34.x  | Pixel-art post-processing               |
| `open`           | 11.0.0  | Opens browser for setup flow            |
| `picocolors`     | 1.1.1   | Terminal colors and styling             |

### Development Tools

- **Build Tool**: Bun's bundler (`bun build`)
- **Linting**: ESLint 9 with TypeScript ESLint
- **Formatting**: Prettier with plugins for import sorting and package.json
- **Type Checking**: TypeScript compiler in noEmit mode

## Architecture Details

### Key Files

| File                      | Purpose                                                        |
| ------------------------- | -------------------------------------------------------------- |
| `src/index.ts`            | CLI entry: default generate, `setup`, `batch`, `post`, `sheet` |
| `src/config.ts`           | Configuration management using `conf` with validation          |
| `src/providers/types.ts`  | `ImageProvider` + generate param/result types                  |
| `src/providers/bing.ts`   | Native Bing Image Creator client (`fetch`)                     |
| `src/batch.ts`            | Manifest-driven batch runner with skip-existing and daily cap  |
| `src/post.ts`             | Sharp post-processing pipeline                                 |
| `src/sheet.ts`            | Sprite-sheet + atlas export                                    |
| `scripts/check-assets.py` | Optional Pillow validator for alpha, size, palette             |
| `package.json`            | Project metadata, scripts, and dependencies                    |

### Data Flow

1. User runs `image-wizard "prompt"` → `src/index.ts` parses command
2. Config validated from `conf` store (`src/config.ts`)
3. `generateImages` in `src/providers/bing.ts` runs: session GET, POST `rt=4` then `rt=3`, poll async results, parse TSE URLs, save JPEGs
4. Batch mode optionally runs `src/post.ts` (sharp) before writing final PNGs

### Configuration

Configuration is stored system-wide via the `conf` package (`projectName: image-wizard-cli`):

- **Windows**: `%APPDATA%\image-wizard-cli\Config\config.json`
- **macOS**: `~/Library/Application Support/image-wizard-cli/config.json`
- **Linux**: `~/.config/image-wizard-cli/config.json`

Required config keys: `auth_cookie_u`, `auth_cookie_srchhpgusr`. Optional: `output_dir`, `num_images`.

## Best Practices and Guidelines

### Code Style

- **TypeScript**: Use strict mode. All code must pass `tsc --noEmit` and ESLint
- **Module imports**: Use ES module syntax. Import ordering is handled by Prettier plugins
- **Error handling**: Always provide meaningful error messages to users via `@clack/prompts` (`p.log.error()`, etc.)
- **Type safety**: Define interfaces for function parameters and return types (see `GenerateImagesParams`, `GenerateImagesResult` in `src/providers/types.ts`)
- **Async/await**: Prefer async/await over callbacks for asynchronous operations

### CLI Development

- **User experience**: Use `@clack/prompts` for all interactive prompts, spinners, and output formatting
- **Colors**: Use `picocolors` for terminal styling
- **Help text**: Commander.js handles help automatically; ensure descriptions are clear
- **Error messages**: On configuration errors, guide users to run `image-wizard setup`
- **Process exit**: Use `process.exit(1)` on errors, `process.exit(0)` on clean cancellation

### Bing Provider

- **Authentication**: Uses Bing cookies (`_U` and `SRCHHPGUSR`) — no OAuth flow
- **Browser simulation**: Realistic headers and session establishment (`GET /images/create`) before create POST
- **Create flow**: Prefer `rt=4`; fall back to `rt=3` when the first response is not a 302 redirect
- **Polling**: Poll `/images/create/async/results/{id}` until ready (5-minute poll timeout; 6-minute overall)
- **Error handling**: Detect blocked prompts, unsupported language, out-of-boosts, and timeouts
- **Image URLs**: Extracted from `src="https://tse...` patterns in the HTML response

### Build & Bundling

- **Target**: Build for Node.js with Bun bundler
- **Entry point**: `src/index.ts` → `dist/index.js`
- **Shebang**: `#!/usr/bin/env node` added via banner
- **External**: `sharp` is marked `--external` (native bindings)
- **Published files**: `dist/`, `README.md`, `LICENSE` only (`package.json` `files` array)

### Configuration Management

- **Validation**: Always validate config with `validateConfig()` before attempting image generation
- **Defaults**: Sensible defaults are set in `src/config.ts` (`output_dir: "./output"`, `num_images: 4`)
- **CLI overrides**: Command-line options override config defaults
- **Secure storage**: Cookies are stored in platform-appropriate config directories via `conf`

### Development Workflow

1. Make changes to TypeScript files in `src/`
2. Run `bun run format && bun run lint:fix && bun run typecheck` before committing (or rely on prebuild/pretest hooks)
3. Test with `bun run dev "test prompt"` (needs valid Bing cookies for a live call)
4. Build with `bun run build` to verify bundling works correctly

### Important Notes

- **Windows compatibility**: Prefer cross-platform path and process APIs
- **Debug logging**: Provider debug goes to stderr when `--verbose` / `quiet: false`
- **Bing API changes**: Relies on Bing's undocumented API; it may break if Bing changes their HTML
- **Cookie requirements**: Valid Bing session cookies (`_U`, `SRCHHPGUSR`) are required for authentication

### Git & Repository

- **Branch**: Main development on `main` branch
- **License**: MIT
- **Package name**: `@involvex/image-wizard-cli`
- **Bin command**: `image-wizard`

## Current work

- See [PHASES.md](PHASES.md). Phases 1–3, 5, 5b/C2, and C1 (native Bing) done; next CLI items are phase 4 presets and phase 8 fallback providers.

## Learned workspace facts

- Batch skip-existing checks `outDir/<category>/`, not the outDir root
- sharp is `--external` in the Bun build (native bindings)
- Bing create tries `rt=4` first, then `rt=3` on a non-302
- Optional Pillow check lives in `scripts/check-assets.py` (not part of npm runtime)
