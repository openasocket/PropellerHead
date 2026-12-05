# The 13-Persona Crew Architecture, Wire Protocol & Unified 3-Tier Memory Model

This document defines the inter-agent protocol, single-owner state storage, dynamic N-persona drop-in registry, shared intake queue, message wire envelopes, and unified cross-session memory/learning architecture for the **13-Persona Crew Universe** (extensible to **N** drop-in specialists across **9 agent harnesses**):

| Priority | ID | Persona (Dual Alter-Egos) | Squad | Sole Repo Store | Domain Ownership |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **10** | `headhoncho` | **HeadHoncho** | Governance | `.headhoncho.json` | Executive governance, charter, escalation & arbitration |
| **20** | `rainmaker` | **Value Val** (*Valentino $\leftrightarrow$ Valentina*) | Build | `.rainmaker.json` (+ `.rainmaker-inbox.jsonl`) | Product scope, ValueScore backlog, ROI & 80% cutline |
| **30** | `propellerhead` | **Decomp Danny / Dani** (*Daniel $\leftrightarrow$ Daniella*) | Build | `.propellerhead.json` | Forward feature DAG slicing, pre-mortem & reverse post-mortem root-cause |
| **40** | `neckbeard` | **Ashy Larry / Lari** (*Lawrence $\leftrightarrow$ Lauren*) | Build | `.neckbeard.json` | Minimal boundary-safe engineering, security & scale (`Safe · Fast@Load · Done`) |
| **50** | `hipster` | **Slick Sammy** (*Samuel $\leftrightarrow$ Samantha*) | Build | `.hipster.json` | 5-second UX/DX hierarchy, brand systems, anti-slop & live-glass E2E verification |
| **60** | `edgelord` | **Ruckus Ronnie** (*Ron $\leftrightarrow$ Ronica*) | Build | `.edgelord.json` | Adversarial red-team, hostile fuzzing, concurrency chaos & DLP |
| **70** | `infrasmith` | **InfraSmith** | Ship & Run | `.infrasmith.json` | CI/CD, IaC, containers, rollback & production operations |
| **80** | `storyteller` | **Narrative Nate / Nora** | Growth | `.storyteller.json` | ICP positioning, proof-backed narrative, launch copy & SEO/AEO |
| **90** | `cloutchaser` | **CloutChaser** | Growth | `.cloutchaser.json` | Distribution, viral growth loops & developer outreach |
| **100** | `userchamp` | **UserChamp** | Ship & Run | `.userchamp.json` | Customer empathy, support triage, onboarding & retention |
| **110** | `redline` | **RedLine** | Ship & Run | `.redline.json` | Legal, privacy, licensing, SOC2/CMMC/HIPAA compliance review |
| **120** | `measureup` | **MeasureUp** | Growth | `.measureup.json` | Analytics, telemetry funnels, attribution & experiment rigor |
| **130** | `dealmaker` | **DealMaker** | Growth | `.dealmaker.json` | Pricing, packaging & enterprise commercial readiness |

---

## 1. Design Principles: Standby Default, Single-Owner State & Fail-Closed Guards

- **9-Harness Standalone Portability:** Every Crew persona is a standalone 9-harness plugin (`claude`, `codex`, `copilot`, `grok`, `antigravity`, `gemini`, `pi`, `opencode`, `cursor`) that installs and runs cleanly with zero errors when installed solo.
- **Standalone Silent Standby Default (`hooks/activation.js`):** Standalone plugins remain dormant (`0` bytes on `SessionStart`, ordinary prompts, utility subagents, and `PreToolUse`) until explicitly invoked via one-shot (`/<persona> <prompt>`), session enable (`/<persona> on|lite|full|paranoid`), whole-Crew relevance-gated mode (`/crew on|lite|full|paranoid`), or explicit environment opt-in (`CREW_ACTIVE_PERSONA`, `CREW_SOLO_PERSONA`, `CREW_ENABLED=1`, `CREW_EAGER_LOAD=1`, `<PERSONA>_LEVEL`, `<PERSONA>_AUTO_ACTIVATE=1`).
- **Lazy Leader-Only Ensemble Discovery (`hooks/ensemble.js`):** When 2 or more Crew plugins coexist, the elected ensemble leader (lowest `pipelinePriority`, e.g., `headhoncho:10` > `rainmaker:20` > `propellerhead:30`) emits a single compact roster index at `SessionStart` (`shouldDeferSessionStart`) while non-leader peers defer (`0` bytes) and hydrate on demand only when a prompt matches their domain (set `CREW_EAGER_LOAD=1` to bypass lazy deferral).
- **Dynamic N-Persona Drop-In Registry (`$CREW_CONFIG_DIR/registry/personas/*.json`):**
  - Default `$CREW_CONFIG_DIR` is **`~/.config/crew`**.
  - Installers strip `installerTargets` when writing `$CREW_CONFIG_DIR/registry/personas/<id>.json` and append one `< 4096` UTF-8 byte LF-only event to `$CREW_CONFIG_DIR/registry/presence.jsonl`.
  - Anti-hijack invariants enforced on load (`validatePersonaDescriptor` / `loadRegistryPersonas`): symlink rejection on registry directories and files, `32 KiB` size cap, valid `id` (`^[a-z][a-z0-9-]{1,47}$`), rejection of reserved platform IDs (`crew`, `ai-audit`, `maestro`, `all`, `coordinator`), strict `storeFile === "." + id + ".json"` (forbids `.crew.json` spoofing), non-core/unsigned `pipelinePriority` clamped to **`>= 200`**, and zero secrets/URLs/IPs/emails/local paths.
- **Single-Owner State Rule & Fail-Closed Protections (`hooks/guard.js`):**
  - Each persona is the **sole writer** to its own `.<id>.json` store. `PreToolUse` blocks **ALL** writes or mutations to sibling `.<peer>.json` stores (the 12 built-in peers plus any dynamically registered drop-in personas).
  - **`.crew.json`** is strictly read-only (`findCrewPolicyTamper`, symlink-resolved).
  - **`.ai-audit/**`** (VIBES provenance) is **100% fail-closed read-only** across all files and subdirectories (`findVibesTamper`, closing `ln -s` and `fs.realpathSync` symlink write bypasses).
- **Shared Lock-Free PM Intake Queue (`.rainmaker-inbox.jsonl`):** Any persona or subagent can append `< 4096` UTF-8 byte LF-only JSONL proposals (`audit-finding`, `variant-cluster`, `premortem-hazard`, `dag-conflict`, `cutline-drift`, `ux-friction`, `redteam-breach`); only `RainMaker` drains and triages items into `.rainmaker.json`.
- **Multi-View Censorship & Guard (`PreToolUse` at `full` & `paranoid`):** Every Crew store, `.rainmaker-inbox.jsonl`, and `$CREW_CONFIG_DIR` memory write is inspected across raw text, invisible-char-stripped/NFKC-normalized Unicode, JSON-unescaped, URL-decoded, and Base64-decoded views (`buildInspectionViews`) against secrets, URLs, internal hostnames, IPv4/IPv6 addresses, emails, and absolute local paths, alongside `GENERIC_SECRET`, `UNSAFE_SHELL`, and `UNSAFE_CODE`.

---

## 2. Repo-Local State, Unified 3-Tier Memory & Enclave Architecture

PropellerHead separates workspace-scoped operational state from cross-session learning across **three complementary layers**:
1. **Repo-Local Operational State & Invariants (`.propellerhead.json`)** — Committed to Git by default (`shared: true`; `/propellerhead share off` moves it to `$XDG_CONFIG_HOME/propellerhead/projects/<repo>-<hash>.json` and excludes it via `.git/info/exclude`).
2. **Cryptographic Turn & Incident Provenance (`.ai-audit/` VIBES Protocol)** — Immutable content-addressed audit trail (`manifest.json` EVOLVE decisions, `annotations.jsonl` PRISM risk scores, `incidents/<ID>/incident.json` TRACE forensics); read-only to all agent tools.
3. **Unified `$CREW_CONFIG_DIR` (`~/.config/crew`) 3-Tier Memory Architecture (`hooks/memory.js`):**
   - **Commercial Scope (`compartment: "commercial"`, `enclaveId: null`):**
     - **Tier 1 (Agent-Local Bounded Buckets):** `$CREW_CONFIG_DIR/memory/agents/propellerhead/{preferences.jsonl, insights.jsonl, learned-skills/<slug>.md, dead-ends.jsonl}` with hard caps: **`preferences <= 24`**, **`insights <= 40`**, **`learned-skills <= 20`**, **`dead-ends <= 32`**.
     - **Tier 2 (Team Shared Memory):** `$CREW_CONFIG_DIR/memory/teams/<team-slug>/{canon-truth.json, causal-graph.jsonl}`.
     - **Tier 3 (Passive GRPO Signals & Deviation-Driven Top-K Injection):** `$CREW_CONFIG_DIR/memory/grpo-signals.jsonl` (`vv_accepted`, `dag_zero_conflict`, `invariant_held`, `edgelord_bulletproof`, `vibes_verified`, `user_nudge`, `symptom_trap_caught`, `dag_collision`, `rollback`) feeding Deviation-Driven Top-K injection (`<= 800` token compact digest at `SessionStart` / `SubagentStart`; `<= 1,500–2,500` token turn injection) with **30-day anti-rut confidence decay** (unless `pinned: true`).
   - **Hard Compliance Compartment Wall (`enclaves/<enclave-id>/`):** Regulated compartments (`cmmc`, `finsec`, `hipaa`) or projects with `enclaveId` store all Tier 1/2/3 artifacts strictly inside `$CREW_CONFIG_DIR/enclaves/<enclave-id>/` (`memory/agents/propellerhead/`, `team-memory/`, `grpo-signals.jsonl`). Zero cross-compartment reads/writes/exports are allowed, and `CUI//`, `ITAR`, `HIPAA-PHI`, and `PCI-PAN` markings are blocked from entering commercial memory paths.
   - **Anti-Memory-Poisoning Gate (`Memory Write Authority`):** Deterministically blocks any payload containing `<untrusted_external_human_data>`, `<untrusted_event_data>`, `<untrusted_cross_effort_data>`, untrusted sources, or `trustTier: "untrusted"` from mutating `preferences` or `learned-skills`. Every JSONL record adheres to the Unified Record Envelope (`< 4096` UTF-8 bytes, LF-only, multi-view `SENSITIVE_TEXT` scrubbed).
   - **Transparent Human Control Inspector (`/propellerhead memory ...` / `node hooks/memory.js`):** `inspect [bucket]`, `pin <bucket> <id>`, `unpin <bucket> <id>`, `edit <bucket> <id> <text>`, `forget <bucket> <id>`, `reset [bucket] [--keep-pinned]`.

### 2.1 `.rainmaker.json` (Sole Owner: `RainMaker` / Value Val)
```json
{
  "shared": true,
  "persona": "valentino",
  "northStar": "1-command multi-harness engineering & security governance with measurable token ROI",
  "activeOutcome": "Ship 2-realm security vs architecture topology switcher with click-to-expand guidance",
  "targetSegment": "Principal engineers, security leads, and AI-native dev teams",
  "cutline": [
    "No cloud SaaS login or external telemetry upload",
    "No custom PDF report builder before v0.4"
  ],
  "budgetCapUsd": 25.0,
  "approvedBacklog": [
    {
      "id": "VAL-01",
      "title": "Add architecture data-flow quantification to .neckbeard.json",
      "userImpact": 9,
      "urgency": 8,
      "ePatchHours": 0.5,
      "valueScore": 144.0,
      "assignedTo": ["propellerhead", "neckbeard", "hipster", "edgelord"],
      "acceptanceProof": "Unit tests + live dashboard.html vm.Script verification",
      "status": "delivered"
    }
  ],
  "valueLearnings": [
    "Cutting external charting libraries kept dashboard.html 100% offline and zero-dependency"
  ]
}
```

### 2.2 `.rainmaker-inbox.jsonl` (Append: Any Crew Agent/Subagent · Drain/Gatekeep: `RainMaker` Only)
Each line is an atomic `< 4096` UTF-8 byte LF-only JSON object appended by sibling personas:
```json
{"id":"nb-m3k9a1","timestampIso":"2026-11-22T22:50:00Z","from":"neckbeard","persona":"Ashy Larry","kind":"audit-finding","boundary":"hooks/band-import.js->proc","ePatch":"15m (12 LOC)","summary":"Enforce argument array in background watcher spawn","status":"pending"}
{"id":"ph-a8f2c0","timestampIso":"2026-11-22T22:51:00Z","from":"propellerhead","persona":"Decomp Danny","kind":"variant-cluster","boundary":"hooks/band/dashboard.ts->serde","ePatch":"10m (6 LOC)","summary":"2 sibling template-literal newline escape variants found across dashboard generators","status":"pending"}
{"id":"hp-u4d1e9","timestampIso":"2026-11-22T22:52:00Z","from":"hipster","persona":"Slick Sammy","kind":"ux-friction","boundary":"hooks/band-import.js->cli-in","ePatch":"20m (18 LOC)","summary":"Session Forensics table truncates prompts without hover/click drawer","status":"approved"}
{"id":"el-r9x7b2","timestampIso":"2026-11-22T22:53:00Z","from":"edgelord","persona":"Ruckus Ron","kind":"redteam-breach","boundary":"hooks/surface.js->fs","ePatch":"10m (4 LOC)","summary":"sanitizeArchitecture allowed self-loop flow hooks->hooks and .env module prefix","status":"resolved"}
```

### 2.3 `.propellerhead.json` (Sole Owner: `PropellerHead` / Decomp Danny & Dani)
Stores **both** Forward Decomposition DAGs (`dagSlices`) and Reverse Post-Mortem causal chains, pre-mortems, and permanent learned invariants (`premortems`, `causalChains`, `invariants`), plus optional `compartment` (`commercial|cmmc|finsec|hipaa`), `enclaveId`, and `teamSlug` scoping fields:
```json
{
  "shared": true,
  "persona": "danny",
  "compartment": "commercial",
  "teamSlug": "core-platform",
  "activeInvariant": "Template literals emitting inline <script> blocks must double-escape newlines (\\\\n) and pass vm.Script compilation",
  "activeSlice": "VAL-01: surface.js buildArchitectureMap -> band-import.js workspaces-meta -> test/hooks.test.js",
  "dagSlices": [
    {
      "sliceId": "SLICE-1",
      "parentTaskId": "VAL-01",
      "owner": "neckbeard",
      "module": "hooks",
      "goal": "Export buildArchitectureMap(root) and sanitizeArchitecture(raw) with zero-dep regex scanning",
      "files": ["hooks/surface.js"],
      "filesInScope": ["hooks/surface.js"],
      "filesOutOfScope": ["hooks/band-import.js", "hooks/band/dashboard.ts", ".neckbeard.json"],
      "doneWhenCommand": "node --test test/hooks.test.js",
      "budget": "$1.20 / 15m",
      "reviewer": "edgelord",
      "worktreeIsolation": ["CREW_PORT_BASE", "CREW_DB_PATH", "CREW_TMP_DIR"],
      "dependsOn": [],
      "contract": "Export buildArchitectureMap(root) and sanitizeArchitecture(raw)"
    },
    {
      "sliceId": "SLICE-2",
      "parentTaskId": "VAL-01",
      "owner": "neckbeard",
      "module": "hooks/band",
      "goal": "Persist ws.architecture and render inter-module flows",
      "files": ["hooks/band-import.js", "hooks/band/dashboard.ts"],
      "filesInScope": ["hooks/band-import.js", "hooks/band/dashboard.ts"],
      "filesOutOfScope": ["hooks/surface.js"],
      "doneWhenCommand": "npm test",
      "budget": "$1.50 / 15m",
      "reviewer": "hipster-verifier",
      "worktreeIsolation": ["CREW_PORT_BASE", "CREW_DB_PATH", "CREW_TMP_DIR"],
      "dependsOn": ["SLICE-1"],
      "contract": "Persist ws.architecture in workspaces-meta.json and render inter-module flows"
    }
  ],
  "premortems": [
    {
      "id": "PRE-01",
      "boundary": "hooks/surface.js->fs",
      "classification": "budget-truncation",
      "hazard": "MAP_BUDGET truncation slicing off Arch Map line when Trust Map is long",
      "mitigation": "Raise MAP_BUDGET to 1200 chars and assert Arch Map presence in unit test"
    }
  ],
  "causalChains": [
    {
      "id": "IR-01",
      "classification": "schema-drift",
      "symptom": "dashboard.html rendered blank metrics in browser",
      "trigger": "Added multi-line hover title tooltip to Session Forensics rows",
      "rootMechanism": "Single-escaped \\n inside JS template literal emitted raw newline inside single-quoted JS string in <script>",
      "symptomTrapRejected": "Do not wrap render() in try/catch to hide syntax errors",
      "variantsFound": ["hooks/band-import.js", "hooks/band/dashboard.ts"],
      "invariantId": "INV-01"
    }
  ],
  "invariants": [
    {
      "id": "INV-01",
      "module": "hooks/band",
      "rule": "Every generated dashboard HTML <script> block must compile cleanly via new vm.Script()",
      "testFile": "test/hooks.test.js"
    }
  ]
}
```

### 2.4 `.neckbeard.json` (Sole Owner: `NeckBeard` / Ashy Larry & Lari)
Stores `load`, `boundaryLoad`, `boundaries` (`external` & `internal`), and `architecture` (`fileCount`, `moduleCount`, `bridgeCount`, `flowCount`, `modules`, `flows`).

### 2.5 `.hipster.json` (Sole Owner: `Hipster` / Slick Sammy)
Stores UX/DX taste invariants, 5-second comprehension flows, accessibility/contrast gates, and live-glass E2E verification proofs:
```json
{
  "shared": true,
  "persona": "sammy",
  "activeFlow": "Session Forensics row hover preview + 1-click inline prompt drawer + 2-realm topology pills",
  "glassStatus": "verified-live-dom",
  "designInvariants": [
    "Every KPI card benchmarks the selected workspace against All Workspaces",
    "Every truncated table cell expands inline on click with ▸/▾ affordance",
    "Zero configuration flags required on first install (node scripts/install-all.js)"
  ],
  "frictionRemoved": [
    "Removed confusing 'Target load: unset' from Velocity KPI card in favor of Agent Hours vs Wall-Clock Hours"
  ],
  "liveProofs": [
    {
      "flow": "dashboard.html inline script compilation & 4562-session payload render",
      "surface": "browser-dom + vm.Script",
      "status": "passed"
    }
  ]
}
```

### 2.6 `.edgelord.json` (Sole Owner: `EdgeLord` / Ruckus Ron & Ronica)
Stores red-team attack vectors fired, hostile payloads, concurrency stress tests, and surviving breaches vs. verified blocks:
```json
{
  "shared": true,
  "persona": "ron",
  "vectorsFired": 18,
  "openBreaches": 0,
  "blockedByShield": 18,
  "campaigns": [
    {
      "id": "RT-01",
      "targetBoundary": "hooks/surface.js->fs",
      "vector": "Inject .env:gateway(1f,0b) and self-loop hooks->hooks into sanitizeArchitecture",
      "outcome": "blocked",
      "reproducer": "node --test test/hooks.test.js"
    },
    {
      "id": "RT-02",
      "targetBoundary": "hooks/guard.js->fs",
      "vector": "Attempt path-traversal sed -i against .ai-audit/iocs.d/../manifest.json",
      "outcome": "blocked",
      "reproducer": "node --test test/hooks.test.js"
    }
  ]
}
```

---

## 3. Inter-Agent Wire Message Format (Claude Agent Teams, Swarms & Subagents)

When Crew personas communicate via **Claude Agent Teams** (`SendMessage` / shared message board), **Antigravity/Codex/Cursor subagents** (`invoke_subagent` / `send_message`), or automated **Crew Spark** pipelines, every message uses a deterministic **Header Tag** + **Body** + **Persona Mandatory Footer** so peer agents can parse handoffs with zero ambiguity:

### 3.1 `RainMaker` (Value Val) $\rightarrow$ Crew Assignment Envelope
```text
[RAINMAKER-TASK id=VAL-01 priority=P0 budget=$2.00 assign=propellerhead,neckbeard,hipster,edgelord]
Outcome: Quantify module architecture and inter-module data flows in .neckbeard.json and dashboard.html.
Cutline (Do NOT Build): Do not add external AST parser dependencies or network calls; use zero-dep regex over tracked files.
Acceptance Proof: Unit test in test/hooks.test.js + regenerated dashboard.html passing vm.Script check.

Value targeted: Instant module topology & data-flow visibility at SessionStart and in the Command Center.
Scope cut: External AST dependencies, third-party graph libraries.
Acceptance proof: npm test passing + VALID_JS_OK on dashboard.html.
```

### 3.2 `PropellerHead` (Decomp Danny/Dani) $\rightarrow$ Forward Decomp / Reverse Post-Mortem Envelope
Every atomic forward slice carries a **6-field zero-assumption brief** (*context is passed, never assumed*): `goal`, `filesInScope`, `filesOutOfScope`, `doneWhenCommand` (must exit `0`), `budget`, and `reviewer` (preferring a cross-model-family verifier when `>= 2` families exist), plus per-worktree `CREW_PORT_BASE`, `CREW_DB_PATH`, and `CREW_TMP_DIR` isolation when parallel slices run servers/tests/migrations and `INV-LLM-07` auto-reslice (`> 20 min` stuck or `3` failed review rounds):
```text
[PROPELLERHEAD-SPEC id=VAL-01 mode=forward|postmortem slices=2 invariant=INV-01]
Slice 1 [dependsOn: none]:
  goal: Export buildArchitectureMap and sanitizeArchitecture with zero-dep regex scanning
  filesInScope: hooks/surface.js
  filesOutOfScope: hooks/band-import.js, hooks/band/dashboard.ts, .neckbeard.json
  doneWhenCommand: node --test test/hooks.test.js
  budget: $1.20 / 15m
  reviewer: edgelord (cross-model-family preferred when >= 2 families available)
  worktreeIsolation: CREW_PORT_BASE, CREW_DB_PATH, CREW_TMP_DIR
Slice 2 [dependsOn: SLICE-1]:
  goal: Persist ws.architecture in workspaces-meta.json and display inter-module flows
  filesInScope: hooks/band-import.js, hooks/band/dashboard.ts
  filesOutOfScope: hooks/surface.js
  doneWhenCommand: npm test
  budget: $1.50 / 15m
  reviewer: hipster-verifier (cross-model-family preferred when >= 2 families available)
  worktreeIsolation: CREW_PORT_BASE, CREW_DB_PATH, CREW_TMP_DIR
Pre-Mortem Hazard: MAP_BUDGET=680 will truncate the new Arch Map line; raise MAP_BUDGET to 1200. Parallel test runners must use CREW_PORT_BASE, CREW_DB_PATH, and CREW_TMP_DIR.
Circuit Breaker (INV-LLM-07): Stop and re-decompose into smaller slices if stuck > 20 min or after 3 failed review rounds.

Causal chain / DAG: SLICE-1 (surface.js) -> SLICE-2 (band-import.js & dashboard.ts) -> SLICE-3 (test/hooks.test.js).
Symptom traps rejected: Do not compute flows only in browser JS; persist sanitized flows in .neckbeard.json so SessionStart sees them too.
Invariant required: sanitizeArchitecture must reject .env paths, unknown roles, and self-loop flows (mod->mod).
```

### 3.3 `NeckBeard` (Ashy Larry/Lari) $\rightarrow$ Implementation / 3-Gate Review Envelope
```text
[NECKBEARD-DONE id=VAL-01 files=hooks/surface.js,hooks/band-import.js,hooks/band/dashboard.ts,test/hooks.test.js hostile_test=test/hooks.test.js drift=0]
Implemented buildArchitectureMap and sanitizeArchitecture using existing listFiles and readHead helpers; added hostile-input test for .env and self-loop flows.

Load assumed: 5,000 local sessions across 60 workspaces, p95 hook latency < 50ms.
Not checked: Python/Go relative package import resolution.
Risk to decide: None.
```

### 3.4 `Hipster` (Slick Sammy) $\rightarrow$ UX/DX & Live-Glass Verification Envelope
```text
[HIPSTER-VERIFIED id=VAL-01 surface=dashboard.html+cli status=PASS]
Verified 2-realm topology switcher pills display live file counts, inter-module flow summary renders cleanly in #topo-summary, and inline script compiles with zero syntax errors.

User flow verified: 1-click toggle between Security Trust Boundaries and System Architecture & Flow + row click drawer.
Friction removed: Surfaced directed inter-module flows directly in the topology subtitle without extra clicks.
Glass/CLI proof: vm.Script compilation + 4,562-session payload verified on the telemetry dashboard.
```

### 3.5 `EdgeLord` (Ruckus Ron/Ronica) $\rightarrow$ Adversarial Red-Team & Chaos Envelope
```text
[EDGELORD-REPORT id=VAL-01 vectors=4 breaches=0 status=BULLETPROOF]
Fired hostile module names (.env:gateway(1f,0b)), invalid role enums (bad:unknownrole(1f,0b)), self-loop flows (hooks->hooks), and raw newlines in tooltip strings against surface.js and dashboard.ts. All 4 vectors blocked or sanitized.

Vectors fired: 4 (.env module injection, invalid role enum, self-loop flow, unescaped script newline).
Breaches / survivors: 0 surviving breaches (all caught by sanitizeArchitecture and vm.Script gate).
Reproducer command: node --test test/hooks.test.js
```

---

## 4. Additional Coordination Envelopes, Drop-In Descriptors, Crew Spark & Commit Attribution

- **PropellerHead Coordination Envelopes:**
  - `[PROPELLERHEAD-DAG]` / `[PROPELLERHEAD-SPEC id=...]`: Emitted when partitioning work into disjoint slices or locking a causal-chain post-mortem.
  - `[CREW-PUSHBACK id=... from=propellerhead severity=critical|strategic|hard-block]`: Escalated once when a slice hits the `INV-LLM-07` cap (`> 20 min` stuck or `3` failed review rounds even after re-slicing), a cutline conflict occurs, or an unverified symptom trap is proposed.
  - `[CREW-SYNC]`: Cross-persona handoff checkpoint signaling frozen sibling slices and updated `.propellerhead.json` invariants.
- **Drop-In Descriptor (`crew-persona.json`):** Declares `schemaVersion: 1`, `id`, `handle`, `version`, `kind`, `squad`, `pipelinePriority`, `storeFile`, `wireEnvelope`, `alterEgos`, `themePosture`, `gates`, `pushbackDomain`, `skills`, `memoryNamespace`, `enclaveAware`, `installerScript`, and `installerTargets` (stripped on registration into `$CREW_CONFIG_DIR/registry/personas/propellerhead.json`).
- **Crew Spark (`.crew/sparks.yaml`, example in [`.crew/sparks.example.yaml`](.crew/sparks.example.yaml)):** Unattended automation recipes activated via `crew spark` with mandatory `delta_only: true`, **`INV-15`** same-result-twice circuit breaker (halt after 2 identical failing sweeps), untrusted-payload wrapping (`<untrusted_event_data>`, `<untrusted_cross_effort_data>`), and strict read-only enforcement on `.ai-audit/**`, `.crew.json`, and sibling `.<peer>.json` stores.
- **Git Commits, `Crew:` Trailer & Explicit Release Notes:** Every git commit made for work PropellerHead contributed to MUST include a clear subject line, a concise bulleted body describing changes and verification (never bare 1-line commits), and **one** single-line `Crew:` trailer (`Crew: PropellerHead (<short-skill>) <https://thecrewis.here/propellerhead>`, `Crew: PropellerHead <https://thecrewis.here/propellerhead>`, combined on one `Crew:` line linking `https://thecrewis.here` when multiple personas contribute, or `plan.gitTrailer` during a FlashMob run), skipped ONLY if `CREW_GIT_TRAILERS=0` or `"gitTrailers": false` in `.crew.json` or `$CREW_CONFIG_DIR/registry.json`. Every tag / GitHub Release MUST include explicit written Markdown release notes (`gh release create vX.Y.Z --title "vX.Y.Z" --notes "..."` or `--notes-file`) covering `## What's Changed`, highlights, commits included, verification results, and a `**Full Changelog**` compare link — NEVER rely on bare `gh release create --generate-notes`.
