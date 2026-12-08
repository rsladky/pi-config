---
name: rust-verify
description: "Fast, cache-friendly Rust verification with Cargo: incremental checks, targeted packages and tests, worktree-safe builds. Use for any cargo build, check, test, clippy or fmt decision in a Rust project."
---

# Rust verification

Goal: the shortest command that proves the change, with the build cache kept intact.

## Pick the command

1. During development: `cargo check` (or `cargo check -p <crate>` in a workspace). It type-checks without codegen and is much cheaper than `cargo build`.
2. One crate or one test target: `--package <crate>` / `--test <name>` / `--lib`. Never rebuild the whole workspace for a change inside one crate.
3. `cargo test` only when behavior must run. Filter with `--test <name>` or `-- <substring>`; use `--no-fail-fast` only when you need every failure.
4. Full validation (`cargo test --workspace`, `cargo clippy --all-targets`, `cargo fmt --check`) belongs to the end of the task and to integration, not to every iteration.
5. `cargo clippy` replaces, not follows, a second `cargo check`: `cargo clippy -p <crate> --all-targets`.

## Never

- `cargo clean`, `cargo clean -p`, or deleting `target/`: it throws away the only thing that makes Rust iteration fast. Only after a corrupted or unreadable build, and say so first.
- `cargo build --release` unless release behavior, optimization or size is the point of the task.
- Repeated identical builds: one command, read its output, then act.
- Reading inside `target/`: it is generated. Exclude it from searches (`rg --glob '!target'`, `find . -path ./target -prune`).
- Changing `CARGO_TARGET_DIR` per run, or pointing several worktrees at one target directory: it serializes builds behind Cargo's lock and mixes features.

## Compile load

- Several agents build at once on one machine: cap each to a few jobs (`cargo check --jobs 4`) so they do not saturate CPU/RAM or fight over the Cargo lock. A warm incremental check stays fast with a low job count.
- Prefer one `cargo check -p <crate>` per iteration over a workspace-wide pass.
- Keep each Git worktree's own `target/`; that is what preserves incremental compilation per task.

## Command output

- `--quiet`, filter to the failing package, or redirect the full log to a temporary file and print only status, short summary and diagnostics.
- Never hide a failure or change an exit code. Keep the real one, open more of the log only when it is needed to diagnose.

## Optional tools (not enabled by default)

- `cargo-nextest`: only speeds up *running* large test suites; it does not make compilation cheaper. Install it for a project whose test run dominates, then `cargo nextest run -p <crate>`. Not worth it for small suites or when the bottleneck is compilation.
- `sccache` (as `RUSTC_WRAPPER`): only pays off for cold, repeated rebuilds of the same dependencies across different target directories or machines. With warm per-worktree `target/` it adds a layer without measurable gain, so it stays off unless a cold-build measurement shows a real win.
