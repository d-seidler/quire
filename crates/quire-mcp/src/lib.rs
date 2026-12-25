//! MCP server of Quire: lets Claude clients (Claude Code, Claude Desktop, the
//! built-in chat) work in the project that is open in Quire.
//!
//! - [`host`]: what the server needs from the app (`QuireHost`, implemented by the Tauri shell).
//! - [`server`]: the MCP tools.
//! - [`http`]: Streamable HTTP on 127.0.0.1 with bearer token and connection file.

pub mod host;
pub mod http;
pub mod server;

pub use host::{
    CommentRequest, EditOutcome, EditRequest, EditorState, HostResult, OpenFile, QuireHost, Status,
};
pub use http::{Connection, McpServer, start};
pub use server::{server_info, tool_list};
