// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `quire --mcp-attach`: the stdio MCP bridge for Claude, without a window.
    if std::env::args().nth(1).as_deref() == Some(quire_lib::mcp_bridge::ATTACH_ARG) {
        if let Err(e) = quire_lib::mcp_bridge::run_attach() {
            eprintln!("quire bridge: {e}");
            std::process::exit(1);
        }
        return;
    }
    quire_lib::run()
}
