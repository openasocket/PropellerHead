// SPDX-License-Identifier: AGPL-3.0-only

pub mod go_lang;
pub mod js_ts;
pub mod python;
pub mod resolve;
pub mod rust_lang;
pub mod sfc;
pub mod strip;

use crate::walk::Language;

pub use resolve::{join_and_normalize_within_root, LocalResolver};
pub use strip::{
    build_line_starts, collect_identifier_references, line_for_offset, strip_comments_and_strings,
    CommentStyle, StringLit, StrippedSource,
};

/// Category of an extracted module/file dependency statement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImportKind {
    /// ESM `import`, `export ... from`, dynamic `import(...)`, CommonJS `require(...)`, or SFC `<script src>`.
    JsModule,
    /// Rust `mod foo;` (with optional `#[path = "..."]`).
    RustMod { custom_path: Option<String> },
    /// Rust `use crate::...`, `use super::...`, `use self::...`.
    RustUse,
    /// Python `import pkg.mod`.
    PythonImport,
    /// Python `from <'.'*level><mod> import sym1, sym2`.
    PythonFrom { level: usize },
    /// Go `import "pkg/path"`.
    GoImport,
    /// File/relative include or module source path (used by C/C++, Ruby, PHP, Dart, Zig, Lua, Shell, Protobuf, Terraform).
    RelativeOrPath,
    /// Symbolic package/namespace import (used by JVM, C#, PHP `use`, Swift, Elixir).
    Namespace,
}

/// A single extracted import/dependency specifier inside a source file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportSpec {
    pub raw: String,
    pub kind: ImportKind,
    pub symbols: Vec<String>,
    pub line: usize,
}

/// Kind of symbol declared in a source file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SymbolKind {
    Function,
    Class,
    Struct,
    Enum,
    Interface,
    Trait,
    Type,
    Const,
    Module,
    Impl,
    Package,
    Service,
    Message,
    Resource,
}

impl SymbolKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SymbolKind::Function => "function",
            SymbolKind::Class => "class",
            SymbolKind::Struct => "struct",
            SymbolKind::Enum => "enum",
            SymbolKind::Interface => "interface",
            SymbolKind::Trait => "trait",
            SymbolKind::Type => "type",
            SymbolKind::Const => "const",
            SymbolKind::Module => "module",
            SymbolKind::Impl => "impl",
            SymbolKind::Package => "package",
            SymbolKind::Service => "service",
            SymbolKind::Message => "message",
            SymbolKind::Resource => "resource",
        }
    }
}

/// A top-level or structural symbol definition inside a source file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SymbolDef {
    pub name: String,
    pub kind: SymbolKind,
    pub line: usize,
    pub exported: bool,
}

/// Uniform output produced by every language scanner.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScannedFile {
    pub imports: Vec<ImportSpec>,
    pub exports: Vec<String>,
    pub definitions: Vec<SymbolDef>,
    pub references: Vec<String>,
}

/// Dispatch `src` to the appropriate language scanner for `language`.
pub fn scan_source(language: Language, src: &str) -> ScannedFile {
    match language {
        Language::JavaScript | Language::TypeScript => js_ts::scan_js_ts(src),
        Language::Vue | Language::Svelte => sfc::scan_vue_or_svelte(src),
        Language::Astro => sfc::scan_astro(src),
        Language::Rust => rust_lang::scan_rust(src),
        Language::Python => python::scan_python(src),
        Language::Go => go_lang::scan_go(src),
        // Tier-2 and boundary languages are wired in Task 1.3.
        _ => ScannedFile::default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn js_ts_scanner_ignores_comments_strings_regex_and_extracts_real_edges() {
        let code = r#"
// import fake1 from './fake1.js';
/*
  require('./fake2.js');
  import('./fake3.js');
*/
const literal = "import fake4 from './fake4.js'; require('./fake5.js')";
const quoteRegex = /["']/;
import defExport, { alpha, beta as b, type MyType } from './utils';
const cjsMod = require('./legacy.cjs');
const tpl = `ignore import('./fake6.js') but keep ${import('./dynamic.mjs')}`;
export { pubFn } from './reexport.ts';
export async function runPipeline(input: MyType) {
    return alpha(cjsMod, input);
}
export class EngineCore {}
export interface GraphNode { id: string; }
export type NodeId = string;
"#;

        let scanned = scan_source(Language::TypeScript, code);
        let raw_imports: Vec<&str> = scanned.imports.iter().map(|i| i.raw.as_str()).collect();
        assert_eq!(
            raw_imports,
            vec![
                "./utils",
                "./legacy.cjs",
                "./dynamic.mjs",
                "./reexport.ts"
            ]
        );
        assert!(scanned.exports.contains(&"runPipeline".to_string()));
        assert!(scanned.exports.contains(&"EngineCore".to_string()));
        assert!(scanned.exports.contains(&"GraphNode".to_string()));
        assert!(scanned.exports.contains(&"NodeId".to_string()));
        assert!(scanned.exports.contains(&"pubFn".to_string()));
        assert!(scanned.references.contains(&"alpha".to_string()));
        assert!(!scanned.references.contains(&"fake4".to_string()));
    }

    #[test]
    fn vue_svelte_and_astro_extract_scripts_and_frontmatter() {
        let vue_src = r#"
<template>
  <div>Don't break on apostrophe</div>
</template>
<!-- <script>import './commented-out.js'</script> -->
<script lang="ts">
export interface Props { title: string; }
</script>
<script setup lang="ts">
import Card from './components/Card.vue';
const count = 0;
</script>
"#;
        let vue_scanned = scan_source(Language::Vue, vue_src);
        let vue_imps: Vec<&str> = vue_scanned.imports.iter().map(|i| i.raw.as_str()).collect();
        assert_eq!(vue_imps, vec!["./components/Card.vue"]);
        assert!(vue_scanned.definitions.iter().any(|d| d.name == "Props"));
        assert!(vue_scanned.definitions.iter().any(|d| d.name == "count"));

        let astro_src = r#"---
import Layout from '../layouts/Base.astro';
import { formatTitle } from '../lib/text';
export const prerender = true;
---
<Layout title={formatTitle("Home")}>
  <script>
    import '../scripts/client';
  </script>
</Layout>
"#;
        let astro_scanned = scan_source(Language::Astro, astro_src);
        let astro_imps: Vec<&str> = astro_scanned.imports.iter().map(|i| i.raw.as_str()).collect();
        assert_eq!(
            astro_imps,
            vec!["../layouts/Base.astro", "../lib/text", "../scripts/client"]
        );
        assert!(astro_scanned.exports.contains(&"prerender".to_string()));
    }

    #[test]
    fn rust_scanner_handles_lifetimes_nested_comments_raw_strings_and_use_trees() {
        let rs_src = r##"
/* outer /* nested use crate::fake_nested::Nope; */ still comment */
// mod fake_line_comment;
pub mod sub;
mod internal_inline {
    pub fn helper() {}
}
use crate::{walk::{WalkResult, self}, lang::strip as st};
use super::sibling::Runner;
use self::sub::Child;

pub struct Graph<'a> {
    label: &'a str,
}

impl<'a> Graph<'a> {
    pub fn label(&self) -> &'a str {
        let raw = r#"use crate::fake_raw::NoWay;"#;
        let _ = raw;
        Runner::exec(self.label)
    }
}
"##;
        let scanned = scan_source(Language::Rust, rs_src);
        let raw_imports: Vec<&str> = scanned.imports.iter().map(|i| i.raw.as_str()).collect();
        assert_eq!(
            raw_imports,
            vec![
                "sub",
                "crate::walk::WalkResult",
                "crate::walk",
                "crate::lang::strip",
                "super::sibling::Runner",
                "self::sub::Child",
            ]
        );
        assert!(scanned
            .definitions
            .iter()
            .any(|d| d.name == "Graph" && d.kind == SymbolKind::Struct && d.exported));
        assert!(scanned
            .definitions
            .iter()
            .any(|d| d.name == "Graph" && d.kind == SymbolKind::Impl));
        assert!(scanned
            .definitions
            .iter()
            .any(|d| d.name == "internal_inline" && d.kind == SymbolKind::Module));
        assert!(scanned.references.contains(&"Runner".to_string()));
        assert!(!scanned.references.contains(&"fake_raw".to_string()));
    }

    #[test]
    fn python_scanner_handles_docstrings_multiline_from_and_async_defs() {
        let py_src = r#"
"""
from .fake_doc import nope
import fake_doc_mod
"""
# import fake_comment
import core.config as cfg
from . import local_mod
from ..shared.db import (
    connect,
    disconnect as close_db,
)

class Repository:
    def query(self):
        return connect()

async def fetch_items():
    return Repository().query()

def _private_helper():
    pass
"#;
        let scanned = scan_source(Language::Python, py_src);
        assert_eq!(scanned.imports.len(), 3);
        assert_eq!(scanned.imports[0].raw, "core.config");
        assert_eq!(
            scanned.imports[1],
            ImportSpec {
                raw: String::new(),
                kind: ImportKind::PythonFrom { level: 1 },
                symbols: vec!["local_mod".to_string()],
                line: 8,
            }
        );
        assert_eq!(scanned.imports[2].raw, "shared.db");
        assert_eq!(
            scanned.imports[2].kind,
            ImportKind::PythonFrom { level: 2 }
        );
        assert_eq!(scanned.imports[2].symbols, vec!["connect", "disconnect"]);
        assert_eq!(scanned.exports, vec!["Repository", "fetch_items"]);
    }

    #[test]
    fn go_scanner_handles_grouped_imports_packages_and_types() {
        let go_src = r#"
package service

// import "example.com/demo/fake_comment"
import "context"
import (
    "fmt"
    auth "example.com/demo/internal/auth"
    _ "example.com/demo/internal/migrations"
)

const rawNote = `import "example.com/demo/fake_raw"`

type (
    Store interface {
        Load(ctx context.Context) error
    }
    Engine struct{}
)

func (e *Engine) Start() string {
    return fmt.Sprint(auth.Check(), rawNote)
}
"#;
        let scanned = scan_source(Language::Go, go_src);
        let imps: Vec<&str> = scanned.imports.iter().map(|i| i.raw.as_str()).collect();
        assert_eq!(
            imps,
            vec![
                "context",
                "fmt",
                "example.com/demo/internal/auth",
                "example.com/demo/internal/migrations",
            ]
        );
        assert!(scanned
            .definitions
            .iter()
            .any(|d| d.name == "service" && d.kind == SymbolKind::Package));
        assert!(scanned
            .definitions
            .iter()
            .any(|d| d.name == "Store" && d.kind == SymbolKind::Interface && d.exported));
        assert!(scanned
            .definitions
            .iter()
            .any(|d| d.name == "Engine" && d.kind == SymbolKind::Struct && d.exported));
        assert!(scanned
            .definitions
            .iter()
            .any(|d| d.name == "Start" && d.kind == SymbolKind::Function && d.exported));
    }

    #[test]
    fn local_resolver_resolves_js_rust_python_and_go_deterministically() {
        let resolver = LocalResolver::from_paths([
            // JS/TS + SFC
            "src/index.ts",
            "src/utils/math.ts",
            "src/components/index.tsx",
            "src/components/Card.vue",
            // Rust
            "crates/core/src/lib.rs",
            "crates/core/src/walk.rs",
            "crates/core/src/lang/mod.rs",
            "crates/core/src/lang/js_ts.rs",
            "crates/core/src/lang/strip.rs",
            // Python
            "pkg/__init__.py",
            "pkg/api/routes.py",
            "pkg/api/deps.py",
            "pkg/shared/__init__.py",
            "pkg/shared/db.py",
            // Go
            "cmd/server/main.go",
            "internal/auth/token.go",
            "internal/auth/verify.go",
            "internal/auth/token_test.go",
        ])
        .with_go_module("example.com/demo");

        // JS/TS extension probing, TS `.js` -> `.ts` ESM mapping, `index.tsx`, `@/` alias
        assert_eq!(
            resolver.resolve_import(
                "src/index.ts",
                Language::TypeScript,
                &ImportSpec {
                    raw: "./utils/math.js".to_string(),
                    kind: ImportKind::JsModule,
                    symbols: vec![],
                    line: 1,
                }
            ),
            vec!["src/utils/math.ts"]
        );
        assert_eq!(
            resolver.resolve_import(
                "src/index.ts",
                Language::TypeScript,
                &ImportSpec {
                    raw: "./components".to_string(),
                    kind: ImportKind::JsModule,
                    symbols: vec![],
                    line: 2,
                }
            ),
            vec!["src/components/index.tsx"]
        );
        assert_eq!(
            resolver.resolve_import(
                "src/components/index.tsx",
                Language::TypeScript,
                &ImportSpec {
                    raw: "@/components/Card.vue".to_string(),
                    kind: ImportKind::JsModule,
                    symbols: vec![],
                    line: 3,
                }
            ),
            vec!["src/components/Card.vue"]
        );

        // Rust `mod lang;`, `use crate::...`, `use super::...` from both `js_ts.rs` and `mod.rs`
        assert_eq!(
            resolver.resolve_import(
                "crates/core/src/lib.rs",
                Language::Rust,
                &ImportSpec {
                    raw: "lang".to_string(),
                    kind: ImportKind::RustMod { custom_path: None },
                    symbols: vec![],
                    line: 1,
                }
            ),
            vec!["crates/core/src/lang/mod.rs"]
        );
        assert_eq!(
            resolver.resolve_import(
                "crates/core/src/lang/js_ts.rs",
                Language::Rust,
                &ImportSpec {
                    raw: "super::strip::CommentStyle".to_string(),
                    kind: ImportKind::RustUse,
                    symbols: vec![],
                    line: 2,
                }
            ),
            vec!["crates/core/src/lang/strip.rs"]
        );
        assert_eq!(
            resolver.resolve_import(
                "crates/core/src/lang/mod.rs",
                Language::Rust,
                &ImportSpec {
                    raw: "super::walk::Language".to_string(),
                    kind: ImportKind::RustUse,
                    symbols: vec![],
                    line: 3,
                }
            ),
            vec!["crates/core/src/walk.rs"]
        );

        // Python relative `from . import deps` and `from ..shared import db`
        assert_eq!(
            resolver.resolve_import(
                "pkg/api/routes.py",
                Language::Python,
                &ImportSpec {
                    raw: String::new(),
                    kind: ImportKind::PythonFrom { level: 1 },
                    symbols: vec!["deps".to_string()],
                    line: 1,
                }
            ),
            vec!["pkg/api/deps.py"]
        );
        assert_eq!(
            resolver.resolve_import(
                "pkg/api/routes.py",
                Language::Python,
                &ImportSpec {
                    raw: "shared".to_string(),
                    kind: ImportKind::PythonFrom { level: 2 },
                    symbols: vec!["db".to_string()],
                    line: 2,
                }
            ),
            vec![
                "pkg/shared/__init__.py",
                "pkg/shared/db.py"
            ]
        );

        // Go package dir mapping (non-test `.go` files only, stdlib ignored)
        assert_eq!(
            resolver.resolve_import(
                "cmd/server/main.go",
                Language::Go,
                &ImportSpec {
                    raw: "example.com/demo/internal/auth".to_string(),
                    kind: ImportKind::GoImport,
                    symbols: vec![],
                    line: 1,
                }
            ),
            vec!["internal/auth/token.go", "internal/auth/verify.go"]
        );
        assert!(resolver
            .resolve_import(
                "cmd/server/main.go",
                Language::Go,
                &ImportSpec {
                    raw: "net/http".to_string(),
                    kind: ImportKind::GoImport,
                    symbols: vec![],
                    line: 2,
                }
            )
            .is_empty());

        // Path traversal escaping project root must never resolve
        assert!(resolver
            .resolve_import(
                "src/index.ts",
                Language::TypeScript,
                &ImportSpec {
                    raw: "../../../outside.ts".to_string(),
                    kind: ImportKind::JsModule,
                    symbols: vec![],
                    line: 3,
                }
            )
            .is_empty());
    }

    #[test]
    fn svelte_and_commonjs_module_exports_extract_cleanly() {
        let svelte_src = r#"
<script context="module" lang="ts">
  export const MODULE_ID = "widget";
</script>
<script lang="ts">
  import { formatVal } from './format';
  export let value = 0;
</script>
<button>{formatVal(value)}</button>
"#;
        let sv = scan_source(Language::Svelte, svelte_src);
        assert_eq!(sv.imports.len(), 1);
        assert_eq!(sv.imports[0].raw, "./format");
        assert!(sv.exports.contains(&"MODULE_ID".to_string()));
        assert!(sv.exports.contains(&"value".to_string()));

        let cjs_src = r#"
const fsSafe = require('../lib/fs-safe');
const pkg = require('node:path');
function buildGraph(root) { return fsSafe.check(root, pkg); }
module.exports = { buildGraph };
"#;
        let cjs = scan_source(Language::JavaScript, cjs_src);
        let imps: Vec<&str> = cjs.imports.iter().map(|i| i.raw.as_str()).collect();
        assert_eq!(imps, vec!["../lib/fs-safe", "node:path"]);
        assert!(cjs.exports.contains(&"buildGraph".to_string()));
        assert!(cjs
            .definitions
            .iter()
            .any(|d| d.name == "buildGraph" && d.kind == SymbolKind::Function));
    }
}
