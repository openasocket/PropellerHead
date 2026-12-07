// SPDX-License-Identifier: AGPL-3.0-only

use std::process;

use propeller_graph::query::{execute_request, help_text, parse_cli_args, CliAction, CliError};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match parse_cli_args(&args) {
        Ok(CliAction::Help) => {
            print!("{}", help_text());
        }
        Ok(CliAction::Version) => {
            println!("propeller-graph {}", env!("CARGO_PKG_VERSION"));
        }
        Ok(CliAction::Run(req)) => match execute_request(&req) {
            Ok(output) => {
                println!("{output}");
            }
            Err(err) => {
                eprintln!("propeller-graph: {err}");
                process::exit(1);
            }
        },
        Err(CliError::Usage(msg)) => {
            eprintln!("propeller-graph: {msg}");
            process::exit(2);
        }
        Err(CliError::Graph(err)) => {
            eprintln!("propeller-graph: {err}");
            process::exit(1);
        }
    }
}
