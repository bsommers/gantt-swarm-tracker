# gantt-swarm-tracker

> **Part of the Game Factory ecosystem** — see the [Game Factory Handbook](https://github.com/bsommers/game-factory-handbook) ([this repo's page](https://github.com/bsommers/game-factory-handbook/blob/HEAD/handbook/02-repos/gantt-swarm-tracker.md)) for how this repo fits with the others.

Zero-dependency local web host tracker with a collapsible parallel Gantt chart, multi-model agent swarm cards, Tron 1977 themes, and live MP4 progress video replay.

## Features

- **Zero runtime npm dependencies** — Pure Node.js ESM (`node:http`, `node:fs`, `node:crypto`, `node:child_process`) + single-file HTML/SVG/CSS dashboard.
- **Collapsible Parallel Gantt Timeline** — Phase & agent swimlanes, animated active stripes, `NOW` cursor, `ALL` / `1H` / `15M` zoom, hover tooltips, and `localStorage` collapse persistence.
- **Agent Swarm & Model Routing** — Role or state grouping, per-agent LOC ownership & event drawer, and badge/bar support for **Claude** (`opus`, `sonnet`, `haiku`, `fable`), **Gemini** (`pro`, `flash`, `flash_lite`), and **GPT-OSS** (`gpt_oss`) models.
- **Token & Cost Analytics** — Per-agent token chips on every swarm card (in / out / cache-read / est. cost / context % / live out-rate) and on every Gantt bar, a header KPI strip (project tokens, est. cost, input and output tokens per minute over the last 1 and 5 minutes with 30-minute sparklines, cache-hit %, peak context), a per-model cost breakdown, and **By Model / Task / Phase / Role / Totals** tables. Sources: `.tracker/tokens/*.json`, Claude Code transcripts (via `.tracker/agents.map.json`, read directly), Antigravity transcripts, and `.tracker/token-timeline.jsonl`.
- **Version-aware pricing** — `lib/pricing.mjs` resolves the price tier from the full model id (`claude-sonnet-5-5` ≠ `sonnet-4-6`), falling back to the plan label (`sonnet`/`opus`/`fable`/`haiku` → current generation). Unknown versions in a known family use that family's newest listed price and are flagged `priceUnverified` (⚠ in the UI). Costs are shown as *est., API list price* as of `PRICING_AS_OF` (2026-11-03). Cache writes are billed at input × 2.0 (1-hour TTL, which Claude Code uses) or × 1.25 (`TRACKER_CACHE_TTL=5m`); per-message TTL breakdowns from the collector are priced exactly. Override prices in `.tracker/pricing.json`.
- **Claude Code token collector** — `gantt-claude-tokens` (or `gantt-tracker --claude-tokens`) reads only usage fields (+ model, timestamp, message id; never content) from Claude Code JSONL transcripts, dedupes by message id, and writes `.tracker/tokens/<agent>.json` and `.tracker/token-timeline.jsonl`.
- **Agent-activity music** — `dashboard/composer.mjs` is a pure, seeded, isomorphic composer: output-token rate drives melody density, register and contour; input + cache-write rate drives bass/pad register and filter cutoff; cache-read ratio drives brightness and reverb send; each agent has its own voice (timbre by model tier, pan by lane, motif by role); lifecycle events, checks and phase changes each have a motif (phase change modulates up a fourth). The Sound Studio plays it live over a sliding window; `gantt-song` renders it offline to WAV.
- **Songs** — Record the live Sound Studio output (MediaRecorder, autosaved every 5 minutes, on stop and on page hide), render the whole session to a deterministic WAV (`gantt-song`, optional MP3/OGG via ffmpeg), auto-render when a phase completes and when all agents finish, and play everything from the dashboard **Songs** panel (`out/songs/`).
- **Project Book & Help Shortcuts** — Built-in markdown documentation reader (`B`, backed by `/api/docs`) and interactive shortcut/CLI quick-reference (`?`, plus `S` Sound Studio, `V` Replay Video, `G` Collapse Gantt, `1`/`2`/`3` Theme modes).
- **Tron 1977 Themes & Palettes** — `GRID` (animated perspective floor), `DARK`, and `LIGHT` modes with 5 neon palettes (`tron-blue`, `mcp-crimson`, `matrix-emerald`, `solar-amber`, `synth-violet`).
- **Progress Video Replay & Time-Travel Scrubber** — Optional headless Chrome frame recorder (`gantt-record`) + server-side `ffmpeg` H.264 MP4 rendering (`POST /api/recording/render`) with `206 Partial Content` streaming and an interactive state-snapshot timelapse slider.
- **Generative Sound Studio** — Pure Web Audio API agent sonification & ambient soundscape studio (`sound-studio.js`) featuring 22 Western, East Asian, Middle Eastern (microtonal Maqamat), and Rich scales; 6 episodes (including Earth Magnetosphere / VLF Chorus & 1970s Minimalist Glass Arpeggios); a 4-channel activity-reactive mixer; and saved presets synced via `/api/sound-presets`.
- **Legacy token files** — An aggregate `.tracker/tokens.json` written by the older per-repo `tokens.mjs` is folded into the same analytics (per agent, per model, totals, est. cost); per-agent `.tracker/tokens/<id>.json` files take precedence. `GET /api/tokens` returns the whole token summary.
- **Media galleries** — Screenshots, previews, character renders and texture maps (gallery tabs), plus a **Media** panel with audio players and video players. Sources: `out/shots`, `out/previews`, `out/music`, `out/sfx`, `out/videos`, and any extra directories listed in `.tracker/media.json`. `GET /api/media` lists them.
- **WAV waveform previews** — Each WAV gets a server-computed peak waveform (`GET /api/wav-peaks`, PCM 8/16/24/32-bit and float32) that shows playback progress and seeks on click.
- **Strict File Confinement** — `/files/*` serves only files inside `out/`, `dist/` and the `.tracker/media.json` directories. Each root's `realpath` is resolved, and the requested file's `realpath` must stay inside it, so a symlinked `out/` or `dist/` (for example on another disk) works while `..`, absolute paths and symlinks that point out of a root get `403`. Song uploads get server-generated names, are limited to `audio/webm` / `audio/ogg` and 50 MB, and land only in `out/songs/`.


## Quick Start

```bash
# 1. Scaffold .tracker/plan.json in your project
node /path/to/gantt-swarm-tracker/bin/track.mjs --init "My Project"

# 2. Start the live dashboard server (default: http://127.0.0.1:4780/)
node /path/to/gantt-swarm-tracker/bin/serve.mjs --root . --port 4780
```

Or install globally / link locally:

```bash
npm install -g .
gantt-track --init "My Project"
gantt-tracker --port 4780
```

## CLI Reference

### `gantt-tracker` (`bin/serve.mjs`)

```bash
gantt-tracker [--root <dir>] [--port <n>] [--host <ip>] [--code-dirs <d1,d2>]
              [--claude-tokens [--session-dir <dir>]...] [--no-auto-songs]
```

- `--root <dir>` (env `TRACKER_ROOT`, default `process.cwd()`)
- `--port <n>` (env `TRACKER_PORT`, default `4780`, `0` for ephemeral port)
- `--host <ip>` (env `TRACKER_HOST`, default `127.0.0.1`)
- `--code-dirs <list>` (env `TRACKER_CODE_DIRS`)
- `--claude-tokens` — run the Claude Code token collector in-process every 5 s (best-effort; errors are logged, never fatal). `--session-dir <dir>` adds subagent auto-discovery.
- `--no-auto-songs` (env `TRACKER_AUTO_SONGS=0`) — do not auto-render `out/songs/<project>-<phase|final>-<timestamp>.wav` on phase completion / all agents done.
- Pricing env: `TRACKER_CACHE_TTL=5m|1h` (cache-write ×1.25 / ×2.0, default 1h), `TRACKER_CACHE_WRITE_MULT=<n>` (explicit multiplier). Render debounce: `TRACKER_SONG_DEBOUNCE_MS` (default 30000).

### `gantt-claude-tokens` (`bin/claude-tokens.mjs`)

```bash
gantt-claude-tokens [--root <dir>] [--session-dir <claude-session-dir>]... [--once | --interval <s>]
```

- Inputs: `.tracker/agents.map.json` (`{"T1": "/path/to/transcript.jsonl"}`) and/or `--session-dir`, which discovers `tasks/*.output` and `subagents/agent-*.jsonl`; unmapped transcripts get agent ids `sub-<first8>`.
- Outputs: `.tracker/tokens/<agent>.json` and `.tracker/token-timeline.jsonl` (rewritten only when changed). Reads transcripts incrementally (appended bytes only).

### `gantt-song` (`bin/song.mjs`)

```bash
gantt-song [--root <dir>] [--minutes 4] [--from <iso>] [--to <iso>] [--seed 1]
           [--preset <name|episode>] [--out out/songs/x.wav] [--mp3] [--ogg] [--json]
```

Fits the whole tracker history (or `--from/--to`) into `--minutes` (default 4, max 15) and renders it with a small zero-dependency synth (oscillators, FM, Karplus-Strong plucks, ADSR, feedback-delay reverb, soft limiter) to 16-bit stereo 44.1 kHz WAV plus a JSON sidecar. Same inputs and seed give identical bytes. `--preset` takes a built-in or saved Sound Studio preset name or an episode id (default: the first saved preset in `.tracker/sound-presets.json`). `--mp3` / `--ogg` encode with `ffmpeg` when it is on `PATH`.

### `gantt-track` (`bin/track.mjs`)

```bash
# Initialize .tracker/plan.json
gantt-track [--root <dir>] --init [projectName] [--force]

# Report agent progress
gantt-track [--root <dir>] <agentId> <start|progress|done|blocked|failed|note> [pct] "<message>"

# Report verification check
gantt-track [--root <dir>] --check <name> <pass|fail|running|skip> "<detail>"

# Update phase status
gantt-track [--root <dir>] --phase <phaseId> <pending|active|done>

# Report token & context usage (input includes cache writes)
gantt-track [--root <dir>] --tokens <agentId> <input> <cacheRead> <output> [contextUsed] [model] [--cache-write <n>]
```

### `gantt-balance` (`bin/balance.mjs`)

```bash
node bin/balance.mjs check --prefs balance.prefs.example.json
node bin/balance.mjs recommend --hosts hosts.json --prefs balance.prefs.example.json --assign 8 --write balance.json
```

Recommends the next job slots from measured CPU, memory, and thread counts. Missing samples stay unknown and the host is held. See `docs/LOAD_BALANCE.md`. The live dashboard is unchanged; any balance panel belongs below the collapsible Live Gantt.

### `gantt-record` (`bin/recorder.mjs`)

Requires `google-chrome` and `ffmpeg` on `PATH`:

```bash
gantt-record [--url <url>] [--root <dir>] [--interval <ms>] [--once]
```

- `--url <url>` (env `TRACKER_URL`, default `http://127.0.0.1:4780/?poll&rec=1`)
- `--root <dir>` (env `TRACKER_ROOT`, default `process.cwd()`)
- `--interval <ms>` (env `REC_INTERVAL_MS`, default `4500`)
- `--once` — Capture a single frame, encode `out/recording/progress-replay.mp4`, and exit.

## Configuration (`plan.json`)

See [PROTOCOL.md](./PROTOCOL.md) for the full schema. Optional header button passthrough:

```json
{
  "project": "My App",
  "appUrl": "http://127.0.0.1:3000",
  "appLabel": "OPEN WEB APP"
}
```

When `appUrl` is omitted or empty, no external app button is rendered.

## Testing

```bash
npm test
```

## License

[MIT](./LICENSE)
