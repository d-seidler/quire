//! MCP tools of Quire (CONTRACT: names, parameters and descriptions are fixed;
//! the bodies are implemented in wave 3).

use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use quire_core::types::{CompileOutcome, Diagnostic, FileEntry, SearchHit, SearchQuery, Severity};
use rmcp::handler::server::router::tool::ToolRouter;
use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{CallToolResult, ContentBlock, ServerCapabilities, ServerConfig};
use rmcp::{ErrorData, ServerHandler, schemars, tool, tool_handler, tool_router};
use serde::Deserialize;

use crate::host::{CommentRequest, EditRequest, HostResult, QuireHost, Status};

/// Instructions every client receives on connect.
pub const INSTRUCTIONS: &str = "Quire ist ein Typst-Editor mit Live-PDF. Diese Werkzeuge arbeiten im gerade \
in Quire geöffneten Projekt, zusammen mit dem Nutzer. Pfade sind relativ zum Projektordner mit '/'. \
Erst `status` aufrufen (offene Datei, Cursor, Auswahl, Kompilierstand). Dateien mit `read_file` lesen \
(enthält ungespeicherte Änderungen), mit `edit_file` ändern (exakter Textersatz wie das Edit-Werkzeug von \
Claude Code). Nach Änderungen `get_diagnostics` prüfen und das Ergebnis mit `render_page` ansehen.";

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ReadFileArgs {
    #[schemars(description = "Projektrelativer Pfad, z. B. kapitel/03_grundlagen.typ")]
    pub path: String,
    #[schemars(description = "Erste Zeile (1-basiert), Standard 1")]
    pub offset: Option<u32>,
    #[schemars(description = "Anzahl Zeilen, Standard 2000")]
    pub limit: Option<u32>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct SearchArgs {
    #[schemars(description = "Suchtext oder regulärer Ausdruck")]
    pub pattern: String,
    #[schemars(description = "pattern als regulären Ausdruck (Rust-Syntax) lesen")]
    pub regex: Option<bool>,
    pub case_sensitive: Option<bool>,
    pub whole_word: Option<bool>,
    #[schemars(description = "Glob relativ zum Projekt, z. B. kapitel/**/*.typ")]
    pub include: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RenderPageArgs {
    #[schemars(
        description = "Seite im PDF, 1-basiert (physische Seite, nicht die gedruckte Seitenzahl)"
    )]
    pub page: u32,
    #[schemars(description = "Auflösung in Pixel pro Zoll, Standard 100, höchstens 300")]
    pub ppi: Option<f32>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct EditFileArgs {
    pub path: String,
    #[schemars(
        description = "Zu ersetzender Text, exakt wie in der Datei; muss eindeutig sein, außer bei replace_all"
    )]
    pub old_string: String,
    pub new_string: String,
    #[schemars(description = "Alle Vorkommen ersetzen")]
    pub replace_all: Option<bool>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct WriteFileArgs {
    pub path: String,
    #[schemars(description = "Kompletter neuer Inhalt")]
    pub content: String,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RevealArgs {
    pub path: String,
    #[schemars(description = "Zeile, 1-basiert")]
    pub line: u32,
    #[schemars(description = "Auch das PDF an die Stelle scrollen (Vorwärtssuche)")]
    pub show_pdf: Option<bool>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ListReviewArgs {
    pub path: String,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct CommentArgs {
    pub path: String,
    #[schemars(
        description = "Exakter Text, der kommentiert wird (erstes Vorkommen); bei Antworten leer lassen"
    )]
    pub quote: Option<String>,
    pub text: String,
    #[schemars(description = "Id eines Kommentars aus list_review, um darauf zu antworten")]
    pub reply_to: Option<String>,
}

#[derive(Clone)]
pub struct QuireServer {
    pub(crate) host: Arc<dyn QuireHost>,
    tool_router: ToolRouter<Self>,
}

impl QuireServer {
    pub fn new(host: Arc<dyn QuireHost>) -> Self {
        Self {
            host,
            tool_router: Self::tool_router(),
        }
    }
}

/// Longest selection `status` shows, in characters.
const MAX_SELECTION: usize = 2000;
/// Default number of lines `read_file` returns.
const DEFAULT_READ_LIMIT: usize = 2000;
/// Longer lines are cut in `read_file` and `search`.
const MAX_LINE: usize = 2000;
/// Most hits `search` lists.
const MAX_HITS: usize = 200;
const DEFAULT_PPI: f32 = 100.0;

impl QuireServer {
    /// Runs a (possibly blocking) host call on a blocking thread.
    async fn host<T, F>(&self, f: F) -> Result<HostResult<T>, ErrorData>
    where
        T: Send + 'static,
        F: FnOnce(&dyn QuireHost) -> HostResult<T> + Send + 'static,
    {
        let host = self.host.clone();
        tokio::task::spawn_blocking(move || f(host.as_ref()))
            .await
            .map_err(|e| ErrorData::internal_error(format!("Werkzeug abgebrochen: {e}"), None))
    }
}

fn text(text: impl Into<String>) -> Result<CallToolResult, ErrorData> {
    Ok(CallToolResult::success(vec![ContentBlock::text(text)]))
}

fn fehler(text: impl Into<String>) -> Result<CallToolResult, ErrorData> {
    Ok(CallToolResult::error(vec![ContentBlock::text(text)]))
}

/// Formats a host result, or passes the host's error on to the model.
fn reply<T>(
    result: HostResult<T>,
    format: impl FnOnce(T) -> String,
) -> Result<CallToolResult, ErrorData> {
    match result {
        Ok(value) => text(format(value)),
        Err(e) => fehler(e),
    }
}

/// `s` cut to at most `max` characters.
fn cut(s: &str, max: usize) -> (&str, bool) {
    match s.char_indices().nth(max) {
        Some((i, _)) => (&s[..i], true),
        None => (s, false),
    }
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

fn format_status(s: Status) -> String {
    let mut out = format!("Projekt: {}\nHauptdatei: {}\n", s.root, s.main);
    match (&s.editor.path, s.editor.cursor) {
        (Some(path), Some(c)) => {
            out += &format!(
                "Aktive Datei: {path}, Zeile {}, Spalte {}\n",
                c.line + 1,
                c.character + 1
            )
        }
        (Some(path), None) => out += &format!("Aktive Datei: {path}\n"),
        (None, _) => out += "Aktive Datei: keine\n",
    }
    match s.editor.selection.as_deref().filter(|sel| !sel.is_empty()) {
        Some(sel) => {
            let total = sel.chars().count();
            let (shown, cut_off) = cut(sel, MAX_SELECTION);
            if cut_off {
                out += &format!(
                    "Auswahl ({total} Zeichen, gekürzt auf die ersten {MAX_SELECTION}):\n{shown}\n"
                );
            } else {
                out += &format!("Auswahl ({total} Zeichen):\n{shown}\n");
            }
        }
        None => out += "Auswahl: keine\n",
    }
    if s.editor.open.is_empty() {
        out += "Offene Tabs: keine\n";
    } else {
        let tabs: Vec<String> = s
            .editor
            .open
            .iter()
            .map(|f| {
                if f.dirty {
                    format!("{} (ungespeichert)", f.path)
                } else {
                    f.path.clone()
                }
            })
            .collect();
        out += &format!("Offene Tabs: {}\n", tabs.join(", "));
    }
    out += &format!(
        "PDF: {}\n",
        plural(s.page_count as usize, "Seite", "Seiten")
    );
    out += &format!(
        "Letzte Kompilierung: {}, {}, {}",
        if s.compile_ok {
            "erfolgreich"
        } else {
            "fehlgeschlagen"
        },
        plural(s.errors as usize, "Fehler", "Fehler"),
        plural(s.warnings as usize, "Warnung", "Warnungen"),
    );
    out
}

fn format_files(files: Vec<FileEntry>) -> String {
    if files.is_empty() {
        return "Keine Dateien.".into();
    }
    let lines: Vec<String> = files
        .into_iter()
        .map(|f| {
            if f.is_dir {
                format!("{}/", f.path)
            } else {
                f.path
            }
        })
        .collect();
    lines.join("\n")
}

/// `cat -n`-style listing of `limit` lines from `offset` (1-based).
fn format_file(
    path: &str,
    content: &str,
    offset: Option<u32>,
    limit: Option<u32>,
) -> Result<String, String> {
    let lines: Vec<&str> = content.lines().collect();
    let total = lines.len();
    if total == 0 {
        return Ok(format!("{path} ist leer."));
    }
    let start = offset.map_or(1, |o| o.max(1) as usize);
    let limit = limit.map_or(DEFAULT_READ_LIMIT, |l| l.max(1) as usize);
    if start > total {
        return Err(format!(
            "offset={start} liegt hinter dem Dateiende; {path} hat {}.",
            plural(total, "Zeile", "Zeilen")
        ));
    }
    let end = (start - 1 + limit).min(total);
    let mut out = String::new();
    for (i, line) in lines[start - 1..end].iter().enumerate() {
        let (shown, cut_off) = cut(line, MAX_LINE);
        out += &format!("{:>6}\t{shown}", start + i);
        if cut_off {
            out += " … (Zeile gekürzt)";
        }
        out.push('\n');
    }
    if start > 1 || end < total {
        out += &format!("\n(Zeilen {start}–{end} von {total}.");
        if end < total {
            out += &format!(" Weiter mit offset={}.", end + 1);
        }
        out.push(')');
    } else {
        out.pop();
    }
    Ok(out)
}

fn format_diagnostics(diagnostics: &[Diagnostic]) -> String {
    if diagnostics.is_empty() {
        return "Keine Fehler oder Warnungen.".into();
    }
    let mut out = Vec::new();
    for d in diagnostics {
        let severity = match d.severity {
            Severity::Error => "Fehler",
            Severity::Warning => "Warnung",
        };
        let place = match (&d.path, d.range) {
            (Some(path), Some(r)) => {
                format!("{path}:{}:{}: ", r.start.line + 1, r.start.character + 1)
            }
            (Some(path), None) => format!("{path}: "),
            (None, _) => String::new(),
        };
        out.push(format!("{place}{severity}: {}", d.message));
        out.extend(d.hints.iter().map(|h| format!("    Hinweis: {h}")));
    }
    out.join("\n")
}

fn format_compile(o: CompileOutcome) -> String {
    let pages = plural(o.page_count as usize, "Seite", "Seiten");
    let head = if o.ok {
        format!("Kompiliert in {} ms, {pages}", o.duration_ms)
    } else if o.page_count > 0 {
        format!(
            "Kompilierung fehlgeschlagen ({} ms); das letzte PDF ({pages}) bleibt sichtbar",
            o.duration_ms
        )
    } else {
        format!("Kompilierung fehlgeschlagen ({} ms)", o.duration_ms)
    };
    format!("{head}\n\n{}", format_diagnostics(&o.diagnostics))
}

fn format_hits(hits: Vec<SearchHit>) -> String {
    if hits.is_empty() {
        return "Keine Treffer.".into();
    }
    let mut out: Vec<String> = hits
        .iter()
        .take(MAX_HITS)
        .map(|h| {
            let (shown, cut_off) = cut(&h.line_text, MAX_LINE);
            let ellipsis = if cut_off { " …" } else { "" };
            format!("{}:{}: {shown}{ellipsis}", h.path, h.range.start.line + 1)
        })
        .collect();
    if hits.len() > MAX_HITS {
        out.push(format!("… und {} weitere Treffer", hits.len() - MAX_HITS));
    }
    out.join("\n")
}

#[tool_router]
impl QuireServer {
    #[tool(
        description = "Projekt, Hauptdatei, offene Datei mit Cursor und Auswahl, offene Tabs, Seitenzahl und Kompilierstand (Fehler/Warnungen)."
    )]
    async fn status(&self) -> Result<CallToolResult, ErrorData> {
        reply(self.host(|h| h.status()).await?, format_status)
    }

    #[tool(description = "Alle Dateien und Ordner des Projekts.")]
    async fn list_files(&self) -> Result<CallToolResult, ErrorData> {
        reply(self.host(|h| h.list_files()).await?, format_files)
    }

    #[tool(
        description = "Liest eine Projektdatei mit Zeilennummern (wie `cat -n`), inklusive ungespeicherter Änderungen im Editor."
    )]
    async fn read_file(
        &self,
        Parameters(args): Parameters<ReadFileArgs>,
    ) -> Result<CallToolResult, ErrorData> {
        let path = args.path.clone();
        let content = match self.host(move |h| h.read_file(&path)).await? {
            Ok(content) => content,
            Err(e) => return fehler(e),
        };
        match format_file(&args.path, &content, args.offset, args.limit) {
            Ok(out) => text(out),
            Err(e) => fehler(e),
        }
    }

    #[tool(description = "Fehler und Warnungen der letzten Kompilierung mit Datei und Zeile.")]
    async fn get_diagnostics(&self) -> Result<CallToolResult, ErrorData> {
        reply(self.host(|h| h.diagnostics()).await?, |d| {
            format_diagnostics(&d)
        })
    }

    #[tool(
        description = "Kompiliert jetzt (mit ungespeicherten Änderungen) und meldet Ergebnis, Dauer, Seitenzahl und Diagnosen."
    )]
    async fn compile(&self) -> Result<CallToolResult, ErrorData> {
        reply(self.host(|h| h.compile()).await?, format_compile)
    }

    #[tool(description = "Projektweite Suche; Treffer mit Datei, Zeile und Zeilentext.")]
    async fn search(
        &self,
        Parameters(args): Parameters<SearchArgs>,
    ) -> Result<CallToolResult, ErrorData> {
        if args.pattern.is_empty() {
            return fehler("pattern ist leer.");
        }
        let query = SearchQuery {
            pattern: args.pattern,
            regex: args.regex.unwrap_or(false),
            case_sensitive: args.case_sensitive.unwrap_or(false),
            whole_word: args.whole_word.unwrap_or(false),
            include: args.include.filter(|i| !i.trim().is_empty()),
        };
        reply(self.host(move |h| h.search(&query)).await?, format_hits)
    }

    #[tool(description = "Eine Seite des aktuellen PDFs als PNG-Bild, um das Ergebnis anzusehen.")]
    async fn render_page(
        &self,
        Parameters(args): Parameters<RenderPageArgs>,
    ) -> Result<CallToolResult, ErrorData> {
        if args.page == 0 {
            return fehler("page ist 1-basiert; die erste Seite ist page=1.");
        }
        let ppi = args
            .ppi
            .filter(|p| p.is_finite())
            .unwrap_or(DEFAULT_PPI)
            .clamp(10.0, 300.0);
        let count = match self.host(|h| h.status()).await? {
            Ok(status) => status.page_count,
            Err(e) => return fehler(e),
        };
        if count == 0 {
            return fehler("Es gibt noch kein PDF; erst `compile` aufrufen und Fehler beheben.");
        }
        if args.page > count {
            return fehler(format!(
                "Seite {} gibt es nicht; das PDF hat {}.",
                args.page,
                plural(count as usize, "Seite", "Seiten")
            ));
        }
        let page = args.page - 1;
        match self.host(move |h| h.render_page(page, ppi)).await? {
            Ok(png) => Ok(CallToolResult::success(vec![
                ContentBlock::image(BASE64.encode(png), "image/png"),
                ContentBlock::text(format!("Seite {} von {count}", args.page)),
            ])),
            Err(e) => fehler(e),
        }
    }

    #[tool(
        description = "Ersetzt exakten Text in einer Datei, im Editor von Quire (rückgängig machbar) und gespeichert. old_string muss eindeutig vorkommen, sonst replace_all setzen oder mehr Kontext angeben."
    )]
    async fn edit_file(
        &self,
        Parameters(args): Parameters<EditFileArgs>,
    ) -> Result<CallToolResult, ErrorData> {
        if args.old_string.is_empty() {
            return fehler("old_string ist leer; für neue Dateien write_file verwenden.");
        }
        if args.old_string == args.new_string {
            return fehler("old_string und new_string sind gleich; es gibt nichts zu ändern.");
        }
        let path = args.path.clone();
        let request = EditRequest {
            path: args.path,
            old_string: args.old_string,
            new_string: args.new_string,
            replace_all: args.replace_all.unwrap_or(false),
        };
        reply(self.host(move |h| h.edit(request)).await?, |o| {
            format!(
                "{} in {path}",
                plural(o.replacements as usize, "Ersetzung", "Ersetzungen")
            )
        })
    }

    #[tool(
        description = "Legt eine Datei an oder überschreibt sie komplett (über den Editor von Quire)."
    )]
    async fn write_file(
        &self,
        Parameters(args): Parameters<WriteFileArgs>,
    ) -> Result<CallToolResult, ErrorData> {
        let lines = args.content.lines().count();
        let WriteFileArgs { path, content } = args;
        let p = path.clone();
        reply(
            self.host(move |h| h.write_file(&p, &content)).await?,
            |()| format!("{path} geschrieben ({})", plural(lines, "Zeile", "Zeilen")),
        )
    }

    #[tool(
        description = "Öffnet eine Datei an einer Zeile im Editor des Nutzers, optional auch die Stelle im PDF."
    )]
    async fn reveal(
        &self,
        Parameters(args): Parameters<RevealArgs>,
    ) -> Result<CallToolResult, ErrorData> {
        if args.line == 0 {
            return fehler("line ist 1-basiert; die erste Zeile ist line=1.");
        }
        let RevealArgs {
            path,
            line,
            show_pdf,
        } = args;
        let p = path.clone();
        reply(
            self.host(move |h| h.reveal(&p, line, show_pdf.unwrap_or(false)))
                .await?,
            |()| format!("{path}:{line} geöffnet"),
        )
    }

    #[tool(
        description = "Offene Vorschläge (Einfügungen/Löschungen) und Kommentare einer Datei mit Autor, Zeile, Text und Antworten. Vorschläge von Claude (KI) sind deine eigenen, noch nicht angenommenen Änderungen."
    )]
    async fn list_review(
        &self,
        Parameters(args): Parameters<ListReviewArgs>,
    ) -> Result<CallToolResult, ErrorData> {
        let path = args.path;
        reply(self.host(move |h| h.review(&path)).await?, |v| {
            serde_json::to_string_pretty(&v).unwrap_or_default()
        })
    }

    #[tool(
        description = "Schreibt einen Kommentar als Claude (KI) an eine Textstelle (quote) oder antwortet auf einen Kommentar (reply_to). Für Hinweise und Rückfragen, ohne den Text zu ändern."
    )]
    async fn comment(
        &self,
        Parameters(args): Parameters<CommentArgs>,
    ) -> Result<CallToolResult, ErrorData> {
        if args.text.trim().is_empty() {
            return fehler("text ist leer.");
        }
        if args.reply_to.is_none() && args.quote.as_deref().unwrap_or("").is_empty() {
            return fehler("quote (kommentierter Text) oder reply_to angeben.");
        }
        let request = CommentRequest {
            path: args.path,
            quote: args.quote.unwrap_or_default(),
            text: args.text,
            reply_to: args.reply_to,
        };
        reply(self.host(move |h| h.comment(request)).await?, |id| {
            format!("Kommentar {id} angelegt")
        })
    }
}

/// The definitions of all tools, as `tools/list` returns them. Used by the stdio
/// bridge (`quire --mcp-attach`), so it and the HTTP server never disagree.
pub fn tool_list() -> Vec<rmcp::model::Tool> {
    QuireServer::tool_router().list_all()
}

/// What the server answers to `initialize` (capabilities, instructions, name).
pub fn server_info() -> ServerConfig {
    ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
        .with_instructions(INSTRUCTIONS)
        .with_server_info(rmcp::model::Implementation::new(
            "quire",
            env!("CARGO_PKG_VERSION"),
        ))
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for QuireServer {
    fn get_info(&self) -> ServerConfig {
        server_info()
    }
}

#[cfg(test)]
#[path = "server_tests.rs"]
mod tool_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_tools_are_registered() {
        let mut namen: Vec<String> = QuireServer::tool_router()
            .list_all()
            .into_iter()
            .map(|t| t.name.to_string())
            .collect();
        namen.sort();
        let mut listed: Vec<String> = tool_list().into_iter().map(|t| t.name.into()).collect();
        listed.sort();
        assert_eq!(listed, namen);
        let info = serde_json::to_value(server_info()).unwrap();
        assert_eq!(info["serverInfo"]["name"], "quire");
        assert!(info["capabilities"]["tools"].is_object(), "{info}");
        assert_eq!(
            namen,
            [
                "comment",
                "compile",
                "edit_file",
                "get_diagnostics",
                "list_files",
                "list_review",
                "read_file",
                "render_page",
                "reveal",
                "search",
                "status",
                "write_file"
            ]
        );
    }
}
