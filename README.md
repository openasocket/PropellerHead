# PropellerHead — Decomp Danny / Dani (`Decomp Danny`)

> **Slice every feature down to an atomic, conflict-free dependency DAG before coding starts; strip every bug, failure, and outage down to its root state transition and structural invariant before a fix is written.**

**`PropellerHead`** is the Systems Decomposition, Pre-Mortem Modeling, and Incident-Response (IR) / Post-Mortem Forensics agent framework in the **5-Character Crew** (`RainMaker` · `PropellerHead` · `NeckBeard` · `Hipster` · `EdgeLord`).

- **Character:** **`Decomp Danny`** (Switchable persona: **Decomp Danny / Daniel** $\leftrightarrow$ **Decomp Dani / Daniella**)
- **CLI Commands & Subagent:** `/propellerhead` · `/danny` · `/decomp` · `/propellerhead-decomp` · `/propellerhead-premortem` · `/propellerhead-ir` · `@propellerhead`
- **Single-Owner Repo Store:** **`.propellerhead.json`** *(Stores forward decomposition DAG slices, pre-mortem hazards, reverse IR causal chains, and permanent learned system invariants)*

---

## 1. Why `PropellerHead` Multiplies `NeckBeard` and `RainMaker`

AI coding agents fail on complex engineering tasks in two predictable ways:
1. **On New Features (Missing Forward Decomposition):** They jump straight from a high-level prompt into editing 12 files at once, tangling module boundaries and creating merge conflicts across subagents.
2. **On Bugs & Incidents (Missing Reverse Decomposition):** They patch the **downstream symptom** (adding a null check, catching and ignoring an exception, or adding a blind retry) instead of tracing backward to the **upstream mechanism** that allowed the invalid state to exist.

**`PropellerHead` (`Decomp Danny / Dani`)** sits directly between **`RainMaker` (`Value Val`)** and **`NeckBeard` (`Ashy Larry / Lari`)**:
- **Branch 1 — Forward Decomposition (`/propellerhead-decomp`):** Takes Value Val’s approved outcome and scope cutline from `.rainmaker.json`, reads Ashy Larry’s `.neckbeard.json` (`boundaries` and `architecture.flows`), and decomposes the work into an ordered **Dependency DAG of Atomic Slices** with disjoint file ownership, explicit interface contracts, and parallel worktree assignments.
- **Branch 2 — Pre-Mortem Failure Modeling (`/propellerhead-premortem`):** Before Ashy Larry writes a line of code, assumes the change ships and causes a P0 outage tomorrow at the `.neckbeard.json` load target—identifying state races, migration traps, partial-write corruption, and budget/truncation limits upfront.
- **Branch 3 — Reverse Decomposition: IR & Post-Mortems (`/propellerhead-ir`):** When a bug, failing test, production incident, or `/neckbeard-audit` finding occurs, reconstructs the deterministic causal chain ($T_0$ boundary entry $\rightarrow$ first state divergence $\rightarrow$ symptom), **explicitly names and bans the Symptom Trap**, scans `.neckbeard.json` `architecture.flows` for every sibling variant in the repo, and defines the exact structural invariant and hostile-input regression test that Ashy Larry must implement.

---

## 2. The 3 Gates of `PropellerHead`

- **Atomic:** Every forward decomposition slice has a single module owner, explicit file list (disjoint across parallel slices), clear input/output contract, and DAG dependency order.
- **Root-Proven:** Every bug, test failure, or incident traces to a deterministic reproduction or concrete state transition—never a guess, and never a downstream symptom patch.
- **Immunized:** Every pre-mortem hazard and post-mortem root cause enumerates all sibling variants across `architecture.flows` and defines a permanent structural invariant (`invariants` in `.propellerhead.json`) backed by a regression test.

---

## 3. Repository Documents for Maestro Agents

- **[`AGENTS.md`](AGENTS.md):** The `<= 110` line core system ruleset for `PropellerHead` (`Decomp Danny / Dani`), ready for injection across all 8 agent harnesses.
- **[`SPEC.md`](SPEC.md):** Complete Maestro implementation blueprint (directory structure, 8-harness manifests, `skills/propellerhead*/SKILL.md`, `agents/propellerhead.md`, `hooks/`, `.propellerhead.json` schema, DAG & fault-tree analyzer, and test suite).
- **[`CREW_PROTOCOL.md`](CREW_PROTOCOL.md):** The 5-Character Crew wire message protocol, single-owner state schemas, and cross-session memory/learning model.
