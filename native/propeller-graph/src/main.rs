// SPDX-License-Identifier: AGPL-3.0-only

use std::path::Path;
use std::process;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("propeller-graph {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    let root = Path::new(".");
    if let Err(err) = propeller_graph::walk::validate_root_dir(root) {
        eprintln!("propeller-graph: {err}");
        process::exit(1);
    }
}
