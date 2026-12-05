# Copilot Instructions

Follow `AGENTS.md` in the repository root for every feature decomposition, pre-mortem, post-mortem root-cause analysis, and coding task. All framing questions, the decomposition ladder, and the four gates (`Atomic`, `Root-Proven`, `Immunized`, `Bounded (INV-LLM-07)`) live there—do not maintain a separate copy here.

Skills in `skills/`:
- `propellerhead` — default Decomposition Ladder, 4 Gates (`Atomic`, `Root-Proven`, `Immunized`, `Bounded (INV-LLM-07)`), persona selection (`danny` / `dani`), and level selection (`lite`, `full`, `paranoid`, `off`).
- `propellerhead-decomp` — Branch 1 (Forward): decompose features and outcomes into an ordered dependency DAG of atomic slices with disjoint file ownership and explicit contracts.
- `propellerhead-premortem` — Branch 2 (Pre-Mortem): stress-test designs before coding against `.neckbeard.json` load targets, races, truncation, partial writes, and schema drift.
- `propellerhead-postmortem` — Branch 3 (Post-Mortem Analysis): 5-Whys & Fault-Tree post-mortem analysis that traces $T_0 \rightarrow$ divergence $\rightarrow$ crash, bans downstream symptom traps, finds sibling variants across `architecture.flows`, and locks permanent invariants.
- `propellerhead-gain` — local telemetry scoreboard for DAG slices shipped, parallel conflict-free slices, symptom traps rejected, sibling variant multiplier, and VIBES TRACE incidents.
- `propellerhead-memory` — unified `$CREW_CONFIG_DIR` 3-Tier Memory Inspector (`inspect`, `pin`, `unpin`, `edit`, `forget`, `reset`) with Hard Compliance Compartment Wall & Anti-Memory-Poisoning Gate audits.

## Git Commits & Releases

- **Commits:** Every git commit MUST have a clear subject line, a concise bulleted body describing changes and verification (never bare 1-line commits), and a single-line `Crew:` trailer (`Crew: PropellerHead <https://thecrewis.here/propellerhead>`, `(<short-skill>)`, multi-persona `https://thecrewis.here`, or `plan.gitTrailer` during a FlashMob run), skipped ONLY if `CREW_GIT_TRAILERS=0` or `"gitTrailers": false` in `.crew.json` / `$CREW_CONFIG_DIR/registry.json`.
- **Releases:** Every tag / GitHub Release MUST pass explicit written Markdown via `gh release create vX.Y.Z --title "vX.Y.Z" --notes "..."` or `--notes-file` covering `## What's Changed`, highlights, commits included, verification results, and a `**Full Changelog**` compare link — NEVER rely on bare `gh release create --generate-notes`.
