/**
 * Runs the node suites — the non-DOM tests that exercise main-process modules and pure renderer
 * logic directly.
 *
 * These were previously bundled by hand into a gitignored scratch area (`.preview/`), which is why
 * they were invisible to lint and un-runnable by any single command. This is the one entry point:
 * each suite is bundled with esbuild into a temp file and executed with node, and the process exits
 * non-zero if any suite fails, so it works as a gate.
 *
 * Run: node tests/run-node-suites.mjs
 * One suite: node tests/run-node-suites.mjs llm/engine-test.ts (or a unique part of its name)
 *
 * Electron is stubbed for the suites that need it (see `tests/stubs/`), because a suite must not
 * touch the real user's app data — several of them delete files by id.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const outDir = join(here, '.build')

const esbuild = join(root, 'node_modules', '@esbuild', 'win32-x64', 'esbuild.exe')
if (!existsSync(esbuild)) throw new Error(`esbuild not found at ${esbuild}`)

/** Every node suite, with the aliases it needs. */
const SUITES = [
  { name: 'agent loop', src: 'agent/agent-test.ts' },
  { name: 'approval gate', src: 'agent/approval-gate-test.ts' },
  { name: 'mcp auto-approve gate (per-server consent)', src: 'agent/mcp-auto-approve-gate-test.ts' },
  { name: 'file diff', src: 'agent/file-diff-test.ts' },
  { name: 'tool protocol', src: 'agent/agent-protocol-test.ts' },
  { name: 'tool protocol (batch)', src: 'agent/agent-protocol2-test.ts' },
  { name: 'agent plan', src: 'agent/plan-test.ts' },
  { name: 'web fetch (extractor, bounds, codes, loop, record)', src: 'agent/web-fetch-test.ts' },
  { name: 'turn end diagnosis', src: 'agent/turn-end-test.ts' },
  { name: 'closing marker and two-tier rescue', src: 'agent/closing-marker-test.ts' },
  { name: 'plan-unfinished notice', src: 'agent/plan-unfinished-test.ts' },
  { name: 'plan inheritance and aborted endings', src: 'agent/plan-inherit-test.ts' },
  { name: 'bounded auto-continue', src: 'agent/auto-continue-test.ts' },
  {
    name: 'outbound history (empty assistant turns, stored shape, every ending)',
    src: 'agent/outbound-history-test.ts',
  },
  { name: 'workspace events', src: 'agent/events-test.ts' },
  { name: 'engine tests', src: 'llm/engine-test.ts' },
  { name: 'models engine', src: 'llm/models-test.ts' },
  { name: 'custom providers (routing + model list)', src: 'llm/custom-provider-test.ts' },
  { name: 'custom providers (store slice)', src: 'providers/provider-config-store-test.ts' },
  { name: 'custom providers (inline edit)', src: 'providers/provider-edit-test.ts' },
  { name: 'session usage (request, capture, pricing rules)', src: 'llm/session-usage-test.ts' },
  { name: 'context window (estimate, breakdown, window, compact point)', src: 'llm/context-window-test.ts' },
  { name: 'context card (figure, badge, rows, pill, em dashes)', src: 'llm/context-card-test.ts' },
  { name: 'context snapshot (session metadata key)', src: 'sessions/context-snapshot-store-test.ts' },
  { name: 'context preferences (compact-point store)', src: 'sessions/context-preferences-store-test.ts' },
  { name: 'terminal module', src: 'llm/terminal-test.ts' },
  { name: 'agent session', src: 'ui/agent-session-test.ts' },
  {
    name: 'time (duration boundaries, backwards clock, local stamp, unchanged age wording)',
    src: 'ui/time-test.ts',
  },
  { name: 'compaction (range, summary turn, send projection, record)', src: 'ui/compaction-test.ts' },
  { name: 'terminal theme mapping', src: 'ui/terminal-theme-test.ts' },
  {
    name: 'theme contrast (slot, preference, resolved map, floor across the range)',
    src: 'ui/theme-contrast-test.ts',
  },
  {
    name: 'lifted canvas (charcoal ladder, tint, dark brand-text on the lifted surfaces)',
    src: 'ui/lifted-canvas-test.ts',
  },
  {
    name: 'window shortcuts (six accelerators, field refusal, no menu)',
    src: 'ui/window-shortcuts-test.ts',
  },
  {
    name: 'startup splash (3000 ms floor, 5000 ms cap, failure, idempotency, cancellation)',
    src: 'splash/splash-controller-test.ts',
  },
  { name: 'terminal pty sessions', src: 'terminal/terminal-pty-test.ts' },
  { name: 'terminal preferences (bounds + store)', src: 'terminal/terminal-preferences-test.ts' },
  { name: 'terminal wire (chunk framing)', src: 'terminal/terminal-wire-test.ts' },
  { name: 'workspace change invalidation', src: 'ui/workspace-changes-test.ts' },
  { name: 'dock rules (explorer double-click)', src: 'ui/dock-rules-test.ts' },
  { name: 'file icons (name precedence, folder map, shipped fills)', src: 'ui/file-icons-rules-test.ts' },
  { name: 'chat sessions', src: 'sessions/chat-sessions-test.ts' },
  { name: 'session resume', src: 'sessions/session-resume-test.ts' },
  { name: 'session click + title flow', src: 'sessions/session-flow-test.ts' },
  { name: 'transcript storage', src: 'sessions/sessions-test.ts' },
  { name: 'transcript v1 compatibility', src: 'sessions/transcript-v1-test.ts' },
  { name: 'auto-approve persistence', src: 'sessions/auto-approve-persistence-test.ts' },
  { name: 'session usage store (metadata key)', src: 'sessions/session-usage-store-test.ts' },
  { name: 'session search rules', src: 'sessions/session-search-test.ts' },
  { name: 'session export renderer', src: 'sessions/session-export-test.ts' },
  { name: 'session commands (search, export)', src: 'sessions/session-commands-test.ts' },
  { name: 'session move (project field, refusals, transcript untouched)', src: 'sessions/session-move-test.ts' },
  { name: 'project instructions', src: 'sessions/project-instructions-test.ts' },
  { name: 'mention rules', src: 'mentions/mentions-test.ts' },
  { name: 'mention files', src: 'mentions/mentions-files-test.ts' },
  { name: 'skill rules', src: 'skills/skills-rules-test.ts' },
  { name: 'skill files', src: 'skills/skills-files-test.ts' },
  { name: 'skill tiers', src: 'skills/skills-tiers-test.ts' },
  { name: 'skill management', src: 'skills/skills-manage-test.ts' },
  { name: 'skill panel rules', src: 'skills/skills-panel-test.ts' },
  { name: 'buddy rules (records, resolve, seed, mcp subset)', src: 'buddies/buddies-rules-test.ts' },
  { name: 'buddy store (custom records, switches, creation write)', src: 'buddies/buddies-store-test.ts' },
  { name: 'buddy list (rows, switches, labels, editor refusals)', src: 'buddies/buddies-list-test.ts' },
  { name: 'buddy glyphs (palette, built-in marks, fallback, glyph bound)', src: 'buddies/buddies-glyphs-test.ts' },
  { name: 'mcp config rules', src: 'mcp/mcp-rules-test.ts' },
  { name: 'mcp servers (files, trust, secrets)', src: 'mcp/mcp-servers-test.ts' },
  { name: 'mcp server update (raw record, trust, stop-before-write)', src: 'mcp/mcp-server-update-test.ts' },
  { name: 'mcp runtime (spawn, tools, stderr)', src: 'mcp/mcp-runtime-test.ts' },
  { name: 'mcp bridge (tool list, consent, failures)', src: 'mcp/mcp-bridge-test.ts' },
  { name: 'mcp settings rules (running, trust, start gate)', src: 'mcp/mcp-settings-rules-test.ts' },
  { name: 'mcp panel rules (rows, status, search, page)', src: 'mcp/mcp-panel-test.ts' },
  { name: 'mcp panel process button (glyph, action, label word)', src: 'mcp/mcp-panel-button-test.ts' },
  { name: 'git porcelain parser', src: 'git/porcelain-test.ts' },
  { name: 'git module', src: 'git/git-module-test.ts' },
  { name: 'write guard rules', src: 'workspace/write-guard-test.ts' },
  { name: 'open root', src: 'workspace/open-root-test.ts' },
  { name: 'recent roots store', src: 'workspace/recent-roots-store-test.ts' },
  { name: 'recent project chips', src: 'workspace/recent-project-chips-test.ts' },
  { name: 'write baseline', src: 'workspace/write-baseline-test.ts' },
  { name: 'image read', src: 'workspace/image-read-test.ts' },
  { name: 'spreadsheet read', src: 'workspace/spreadsheet-read-test.ts' },
  { name: 'spreadsheet write', src: 'workspace/spreadsheet-write-test.ts' },
  { name: 'session project rules', src: 'sessions/session-project-test.ts' },
  { name: 'root name (last segment, trailing separator, absent root)', src: 'sessions/root-name-test.ts' },
  { name: 'orphan sweep', src: 'sessions/sweep-test.ts' },
  { name: 'image attachment rules (mime, caps, content parts)', src: 'attachments/image-attachments-rules-test.ts' },
  { name: 'attachment picker (selection, cancel, dialog options)', src: 'attachments/attachment-picker-test.ts' },
  { name: 'image attachment store (save, read, retention, sweep)', src: 'attachments/image-attachments-store-test.ts' },
  {
    name: 'image attachment capture (gate, capture rules, order)',
    src: 'attachments/image-attachments-capture-test.ts',
  },
  {
    name: 'image attachment send (data URL, cap, send resolver)',
    src: 'attachments/image-attachments-send-test.ts',
  },
  {
    name: 'agent request images (parts on the wire, abort on a miss)',
    src: 'agent/agent-request-images-test.ts',
  },
  {
    name: 'agent request context snapshot (parts measured, wire unchanged)',
    src: 'agent/context-snapshot-request-test.ts',
  },
  { name: 'composer commands (slash rules)', src: 'ui/composer-commands-test.ts' },
  { name: 'context menu (composer and chat templates, payload schema)', src: 'ui/context-menu-test.ts' },
  { name: 'preview kind (dispatch rule, pdf bytes, document cap)', src: 'ui/preview-kind-test.ts' },
  { name: 'docx convert (mammoth over a real container)', src: 'ui/docx-convert-test.ts' },
  { name: 'document read (base64 round trip, refusals)', src: 'workspace/document-read-test.ts' },
  {
    name: 'path actions (remove from disk, show in folder, refusals)',
    src: 'workspace/path-actions-test.ts',
  },
  { name: 'window zoom (rule + titlebar acts)', src: 'ui/window-zoom-test.ts' },
  { name: 'appearance preferences (alignment, font presets, store)', src: 'ui/appearance-preferences-test.ts' },
  { name: 'section collapse (in flight, completion, manual toggle, purity)', src: 'ui/section-collapse-test.ts' },
  { name: 'update rules (status word, offers, error codes, purity)', src: 'updates/updates-rules-test.ts' },
  {
    name: 'update install (silent args, background settings, wired events)',
    src: 'updates/updates-install-test.ts',
  },
  {
    name: 'update install on quit (silent args, once, only when ready)',
    src: 'updates/updates-quit-test.ts',
  },
  {
    name: 'update cache sweep (installers only, idle only, absent dir, failure)',
    src: 'updates/updates-cache-test.ts',
  },
  {
    name: 'update cache sweep after an install (up-to-date, locked installer, one deferred pass)',
    src: 'updates/updates-cache-lock-test.ts',
  },
  {
    name: 'update recovery (marker read, signedness gate, logger, shell hand-off)',
    src: 'updates/updates-recovery-test.ts',
  },
  {
    name: 'update install intent (marker written before the installer, silent pair unchanged)',
    src: 'updates/updates-intent-test.ts',
  },
  {
    name: 'update SAC policy (reg arguments, value mapping, fail-open)',
    src: 'updates/updates-sac-policy-test.ts',
  },
  {
    name: 'engine spawn law (allowlist, arg array, refusal codes, version probe)',
    src: 'engines/engine-spawn-test.ts',
  },
  { name: 'acp client (handshake, tool call, consent, event stream)', src: 'engines/acp-client-test.ts' },
  {
    name: 'kimi launch config and turn (acp args, allowlist binary, stdin policy, fixture handshake)',
    src: 'engines/engine-kimi-test.ts',
  },
  {
    name: 'opencode launch config and turn (acp args, allowlist binary, stdin policy, fixture handshake)',
    src: 'engines/engine-opencode-test.ts',
  },
  {
    name: 'codex jsonl mapper (captured vocabulary, tool calls, usage, exit cause)',
    src: 'engines/codex-jsonl-test.ts',
  },
  {
    name: 'codex launch config and turn (sandbox args, install pattern, cancel, capture)',
    src: 'engines/engine-codex-test.ts',
  },
  {
    name: 'codex turn binary (saved override, PATH order, shims only, PATH .exe)',
    src: 'engines/engine-codex-binary-test.ts',
  },
  {
    name: 'codex failure visibility (stderr tail, exit code, coded refusals, probe baseline)',
    src: 'engines/engine-codex-failure-test.ts',
  },
  {
    name: 'engine preferences (mode to sandbox flag, path override order, refused probe)',
    src: 'engines/engine-preferences-test.ts',
  },
  {
    name: 'engine turn input (optional engine model, its bound, refusals)',
    src: 'engines/engine-turn-input-test.ts',
  },
  {
    name: 'engine model catalogue (judged before set_model, unknown refused, current model always valid)',
    src: 'engines/engine-model-catalogue-test.ts',
  },
  {
    name: 'codex child lifecycle (stdin closed at spawn, per-turn child, reap, silent exit, cancel)',
    src: 'engines/engine-lifecycle-test.ts',
  },
  {
    name: 'acp turn lifecycle (per-turn child, tree reaped on close, call bound, every ending kind)',
    src: 'engines/engine-acp-lifecycle-test.ts',
  },
  { name: 'session engine (additive-optional engineId, Sam default)', src: 'sessions/session-engine-test.ts' },
  {
    name: 'transcript branches (parked tails, checked-out trail, legacy read, re-run history)',
    src: 'sessions/transcript-versions-test.ts',
  },
  {
    name: 'session row (engine name, Sam pair, unnamed engine)',
    src: 'sessions/session-row-test.ts',
  },
  {
    name: 'combo protocol (schema, slug, disposition, eligibility, walk, v3 read)',
    src: 'combos/combos-protocol-test.ts',
  },
  { name: 'combo store (CRUD, rehydrate)', src: 'combos/combos-store-test.ts' },
  {
    name: 'combo module (boot load, file, CRUD, corrupt, limit)',
    src: 'combos/combos-module-test.ts',
  },
  {
    name: 'combo failover (429 then answer, all fail, skipped head)',
    src: 'combos/combo-failover-test.ts',
  },
  {
    name: 'memory v1 (index, sanitizer, fan-out, supersede/restore, mtime skip, zero-LLM)',
    src: 'memory/memory-test.ts',
  },
  {
    name: 'memory episodes (extraction, sanitizer, page writer, rotation, brief, quiet failure)',
    src: 'memory/episodes-test.ts',
  },
]

mkdirSync(outDir, { recursive: true })

// The full list is the gate. Arguments narrow it to the suites a turn touched, so an isolated run is
// still one npm-script invocation rather than a hand-bundled one-off.
const requested = process.argv.slice(2)
const selected =
  requested.length === 0
    ? SUITES
    : SUITES.filter((suite) =>
        requested.some((needle) => suite.src === needle || suite.name.toLowerCase().includes(needle.toLowerCase()))
      )
if (selected.length === 0) throw new Error(`No node suite matches ${requested.join(', ')}`)

// `electron` and `electron-conveyor/main` are external (they cannot load outside electron), and are
// redirected to the stubs by a `--require` preload rather than by editing each suite.
const requireShim = join(here, 'stubs', 'register.cjs')

let failed = 0
for (const suite of selected) {
  const entry = join(here, suite.src)
  const out = join(outDir, suite.src.replace(/[\\/]/g, '-').replace(/\.ts$/, '.cjs'))

  // A private userData directory per suite, so the electron stub's `app.getPath` and the suite agree
  // on where files go — and so no suite can touch the real user's app data. The sessions suites
  // refuse to run without it, which is the property that makes them safe to run anywhere.
  const userData = mkdtempSync(join(tmpdir(), 'sam-ai-node-suite-'))

  try {
    execFileSync(
      esbuild,
      [
        entry,
        '--bundle',
        '--platform=node',
        '--format=cjs',
        `--outfile=${out}`,
        // Left external so the runtime `require` goes through tests/stubs/register.cjs. Bundling
        // them inlines the real Electron entry point, which throws outside Electron before the stub
        // can be reached.
        '--external:electron',
        '--external:electron-conveyor/main',
        // Also external, for the same reason: the updater module is the one place this app wraps
        // electron-updater, and the package cannot run outside a packaged build at all — it reads
        // `app-update.yml` off `process.resourcesPath` and spawns the downloaded installer. Left external,
        // the runtime `require` goes through the stub above, which records the install arguments.
        '--external:electron-updater',
        // Also external, for a different reason: the workbook parser is a main-process dependency the
        // app itself externalizes (`externalizeDepsPlugin` in electron.vite.config.ts), and several
        // suites reach it transitively through `workspace.ts`. Inlining it would bundle two megabytes
        // into every one of those bundles — paying a per-suite cost for a parser most of them never
        // call — and would test an artifact the app never runs.
        '--external:exceljs',
        // Also external, for the same reason: the MCP SDK is a main-process dependency the app
        // externalizes too, and it is the thing that actually spawns the child the runtime suite
        // measures. Inlining it would test a copy of the spawner rather than the shipped one.
        '--external:@modelcontextprotocol/sdk',
        '--external:@modelcontextprotocol/sdk/*',
        // Also external, for the same reason again: the manifest parser is a main-process dependency
        // the app externalizes too, and the renderer never reaches it. Inlining it would bundle a
        // parser into suites that never call it, and would test a copy rather than the shipped one.
        '--external:yaml',
        // Also external, for the same reason again: `node-pty` is a native module, whose binary is
        // built or prebuilt per platform, and no suite loads it — the PTY suites drive a fake process
        // instead. Bundling it would try to inline a native binding, and would test a spawner the app
        // never runs.
        '--external:node-pty',
        // And again for the document reader: the docx suite's whole value is that mammoth's *own*
        // reader produced the html, so inlining a copy would make the claim about the copy. Left
        // external, node resolves the package the way any consumer does.
        '--external:mammoth',
        '--log-level=error',
      ],
      { stdio: 'inherit' }
    )
  } catch {
    console.log(`${suite.name}: BUNDLE FAILED`)
    failed++
    continue
  }

  try {
    execFileSync(process.execPath, ['--require', requireShim, out], {
      stdio: 'inherit',
      env: { ...process.env, SAM_TEST_USER_DATA: userData },
    })
    console.log(`${suite.name}: ok`)
  } catch {
    console.log(`${suite.name}: FAILED`)
    failed++
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
}

rmSync(outDir, { recursive: true, force: true })

if (failed) {
  console.error(`\n${failed} node suite(s) failed`)
  process.exit(1)
}
console.log(`\nall ${selected.length} node suites passed`)
