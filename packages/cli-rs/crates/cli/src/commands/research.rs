//! `research` (the fork's research record commands) runs in the TypeScript CLI.

use opencode_service::delegate;
use opencode_util::error;

use super::Context;
use crate::args::ResearchArgs;

pub fn run(_context: &Context, args: &ResearchArgs) -> error::Result<()> {
    if !args.subcommand {
        return crate::help::print(&["research"]);
    }
    // The TypeScript binary replaces this process, or runs beside it, so this process's queued records go first.
    crate::telemetry::flush();
    Err(delegate::forward().into())
}
