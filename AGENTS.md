# maniamap development and quality guideline

This file is the single source of truth for anyone, human or AI agent, changing
`maniamap` (`WaterLily5297/mapping`). `CLAUDE.md` only points here.

Work like an engineer who owns this codebase. No "vibe coding" (code that runs
today and costs a year of fixes later). Always go in this order: confirm the spec → agree on
the design → implement the smallest diff → verify → make a clean commit.

## 1. Language

- Conversation with the user, design discussions and review explanations:
  Japanese.
- Everything in the repository (code, identifiers, comments, tests,
  `AGENTS.md` / `CLAUDE.md`, `docs/`, commit messages, pull request
  descriptions): English only.

## 2. Honest, readable documentation

- When editing `README.md`, `AGENTS.md` or anything in `docs/` (for example
  `docs/technical.md` and `docs/real-audio-signoff.md`), check the current
  code first and treat it as the primary source. Never describe features,
  commands or APIs that do not exist.
- When a spec, CLI option, architecture or verification procedure changes,
  update the matching documentation in the same change: minimal, and written so
  a person can follow it.
- Application documentation lives in `README.md` and `docs/technical.md`;
  research (questions, data, splits, measured and negative results) in
  `docs/research.md` and `docs/research/`; each experiment in its own
  `experiments/<name>/README.md` with its status.
- Report a measured result together with its data, split, sample size and
  command, and say when its output is not stored in the repository. Do not
  present experimental or unpublished work as released functionality. Keep negative results.
- Keep third-party notices (`THIRD_PARTY_NOTICES.md`), dataset terms and the
  disclosure that AI assistants were used. Plain, specific prose; no
  promotional wording.
- Keep this guideline itself accurate. When the project layout or the CI setup
  (`.github/workflows/`) changes, update this file to match.

## 3. Architecture boundaries and robustness (maniamap invariants)

Read the existing code of a module before changing it, and never break these
boundaries:

- Keep module boundaries loose and clear
  - `src/vibe/` (Vibe Mapping v2: absolute lane placement from each sound
    event's onset ms, LN length and stereo position) stays a fully independent
    pipeline. Do not add beat/bar snapping, preset patterns, star rating or
    playability correction, or any dependency on the regular or Ranked lane
    models in `src/automap/`. (Reporting the star rating of the finished chart,
    as `src/vibe/chart.ts` does, is fine; using it to change the chart is not.)
  - Do not mix the responsibilities of `src/automap/` (rule-based,
    sound-driven and learned Ranked 4K/7K mappers, etc.), `src/core/`,
    `src/analysis/`, `src/tools/`, `src/ai/` and `src/ui/`.
- Data integrity and purity
  - `src/core/beatmap.ts` keeps a lossless `.osu` v14 round trip for every
    key count from 1K to 18K.
  - Chart transforms (`src/tools/transforms.ts` and similar) are pure functions
    (`Beatmap -> new Beatmap`) and never mutate their input.
- Determinism and robustness
  - Chart generation must be byte-for-byte identical across two independent
    runs. No unseeded randomness (use `src/core/rng.ts`) and no nondeterministic
    iteration order.
  - Guard abnormal input (broken `.osu`, silent or very short audio, extreme
    BPM, missing parameters, ...) with bounds checks and loop guards
    (`src/core/guard.ts`).

## 4. Implementation quality

- No monkey patches. Do not force features or fixes in by rewriting
  globals or with ad hoc patches. Extend the existing interfaces and types
  properly.
- Use modern syntax where it helps. TypeScript (ES2022, `strict: true`) and
  Python 3.10: type narrowing, destructuring, optional chaining and the like.
  Avoid verbose, bloated code.
- Never swallow errors. No empty `catch`, no silently ignored errors, no
  casual `any` / `@ts-ignore` / `@ts-expect-error`, and never delete a test or
  loosen its conditions to make it pass. Find the cause, then propagate the
  error or recover from it deliberately.
- No sleep-based synchronization. Do not wait for async work with
  `setTimeout` / `time.sleep` delays or polling. Synchronize on Web Worker
  message events, `Promise` / `async`-`await`, and child-process (`ffmpeg`,
  Python) exit and stream events.

## 5. Technology choices, runtimes, performance and safety

- No needless over-engineering or new stacks.
  - `src/ui/` stays Vanilla TypeScript + Vite 5.4 + Canvas + Web Worker. Do not
    add React, Vue, WASM in another language or other dependencies without a
    real reason.
- No fine-grained calls across boundaries.
  - Between the main thread and a Web Worker, or between Node and a Python /
    `ffmpeg` child process, never round-trip per element, per note or per
    sample. Pass data in batches (`TypedArray`s as `Transferable`s) and stay
    within the time and peak-memory budgets.
- Runtime versions.
  - Stay compatible with Node.js 20 (pinned in CI, `engines.node` in
    `package.json`) and Python 3.10 (the Mapperatorinator / LoRA,
    MuG Diffusion and separation environments created by `scripts/setup-*.sh`).
    Do not require experimental features or versions the ecosystem does not
    support yet (for example Python 3.13 free-threading).
- Security and dependency hygiene.
  - Call external processes (`ffmpeg`, Python, Demucs) with argument arrays
    (`execFile` / `spawn`), never by concatenating shell strings, to prevent
    command injection. Validate file paths to prevent path traversal.
  - Never disable or bypass CI or security checks (or Dependabot, if it is
    enabled) because they are inconvenient.

## 6. Git hygiene, verification and commit messages

- Never commit temporary files or assets.
  - Before every commit, check `git status` and `git diff` for temporary files,
    debug output, caches, `.claude/` worktree leftovers, audio files, separated
    stems and Ranked chart data. Extend `.gitignore` first if needed.
  - Real-audio tests download their audio at run time and check its SHA-256, as
    described in `docs/real-audio-signoff.md`. Never commit audio.
- Run the CI checks before reporting a change as done.
  - For every change, run these and read the actual results:
    - `npm run typecheck`
    - `npm test`
    - `npm run build`
  - Depending on what changed, also run:
    - Vibe Mapping or benchmark changes:
      `npx tsx scripts/bench/vibe-bench.ts v2-suite`
    - Python script changes:
      `python3 scripts/bench/prepare-lane-corpus.py --self-test`
    - UI (`src/ui/`) changes: state whether the local E2E checks
      (`scripts/e2e/studio-smoke.mjs`, `scripts/e2e/editor-timing.mjs`) are
      needed, and whether they were run.
  - If a check could not be run, report what was verified and what was not,
    separately and clearly.
- Commit messages people can review (in English).
  - Use Conventional Commits, for example
    `fix(vibe): prevent duplicate onset notes within 5ms window`. Say what
    changed and why in short, plain English a reviewer understands at a
    glance. No jargon piles or grandiose AI-style wording.
