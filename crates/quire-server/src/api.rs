//! JSON types of the REST API (CONTRACT). Mirror: `frontend/web/src/api/types.ts`.
//! Field names are camelCase on the wire; ids are UUIDs, times Unix milliseconds.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub use quire_collab::TreeEntry;

/// Unix milliseconds.
pub type Millis = i64;

/// Role in a project. Order matters: `Read < Review < Edit < Owner`.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, sqlx::Type,
)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "project_role", rename_all = "lowercase")]
pub enum Role {
    Read,
    Review,
    Edit,
    Owner,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Locale {
    De,
    En,
}

// ---- users and auth ---------------------------------------------------------------------

/// The signed-in account.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: Uuid,
    pub email: String,
    pub name: String,
    /// CSS colour (`#rrggbb`), used for cursors and review.
    pub color: String,
    pub is_admin: bool,
    pub locale: Locale,
}

/// Another account as members and authors are shown.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserRef {
    pub id: Uuid,
    pub name: String,
    pub email: String,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthState {
    pub user: User,
    /// Value for header `X-Quire-CSRF` (empty for bearer-token clients).
    pub csrf: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterRequest {
    /// Required unless `Config::registration` is `open`.
    pub invite_token: Option<String>,
    pub email: String,
    pub name: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMe {
    pub name: Option<String>,
    pub color: Option<String>,
    pub locale: Option<Locale>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangePassword {
    pub current: String,
    pub new: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountInviteInfo {
    /// Fixed address of the invite, if any.
    pub email: Option<String>,
    pub expires_at: Millis,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessToken {
    pub id: Uuid,
    pub name: String,
    pub created_at: Millis,
    pub last_used: Option<Millis>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateToken {
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedToken {
    #[serde(flatten)]
    pub info: AccessToken,
    /// `qt_<base64url>`; only returned here.
    pub token: String,
}

// ---- projects ------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub id: Uuid,
    pub name: String,
    /// The caller's role.
    pub role: Role,
    pub owner: UserRef,
    pub main_file: Option<String>,
    pub size_bytes: i64,
    pub created_at: Millis,
    pub updated_at: Millis,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub user: UserRef,
    pub role: Role,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    #[serde(flatten)]
    pub summary: ProjectSummary,
    pub members: Vec<Member>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProject {
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProject {
    pub name: Option<String>,
    pub main_file: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddMember {
    pub email: String,
    pub role: Role,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetRole {
    pub role: Role,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInvite {
    pub id: Uuid,
    pub role: Role,
    pub email: Option<String>,
    /// Full link; only in the answer to `POST` (the token is not stored).
    pub link: Option<String>,
    pub created_at: Millis,
    pub expires_at: Millis,
    pub max_uses: Option<i32>,
    pub uses: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectInvite {
    /// Not `owner`.
    pub role: Role,
    pub email: Option<String>,
    /// Default 14.
    pub expires_in_days: Option<u32>,
    pub max_uses: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInviteInfo {
    pub project_name: String,
    pub role: Role,
    pub invited_by: Option<UserRef>,
}

// ---- admin ---------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminUser {
    #[serde(flatten)]
    pub user: User,
    pub disabled: bool,
    pub created_at: Millis,
    pub project_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminUpdateUser {
    pub name: Option<String>,
    pub is_admin: Option<bool>,
    pub disabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountInvite {
    pub id: Uuid,
    pub email: Option<String>,
    pub make_admin: bool,
    /// Only in the answer to `POST`.
    pub link: Option<String>,
    pub created_at: Millis,
    pub expires_at: Millis,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAccountInvite {
    pub email: Option<String>,
    #[serde(default)]
    pub make_admin: bool,
    pub expires_in_days: Option<u32>,
}

// ---- wave 2: review index, chat, notifications, fonts ---------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummary {
    /// Id of the comment item in the file's Yjs `review` map.
    pub id: String,
    pub path: String,
    pub author: UserRef,
    /// Commented text when the thread was opened.
    pub quote: String,
    /// First message.
    pub text: String,
    pub reply_count: i32,
    pub created_at: Millis,
    pub resolved_at: Option<Millis>,
    pub resolved_by: Option<UserRef>,
    pub last_activity: Millis,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: Uuid,
    pub project_id: Uuid,
    pub author: UserRef,
    pub body: String,
    pub created_at: Millis,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostChat {
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "kind"
)]
pub enum NotificationKind {
    /// Someone mentioned the user in a comment or reply.
    Mention {
        path: String,
        thread_id: String,
        excerpt: String,
    },
    /// A reply in a thread the user started or replied to.
    Reply {
        path: String,
        thread_id: String,
        excerpt: String,
    },
    /// The user was added to a project or got a new role.
    Shared { role: Role },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub id: Uuid,
    pub project_id: Uuid,
    pub project_name: String,
    pub actor: Option<UserRef>,
    #[serde(flatten)]
    pub kind: NotificationKind,
    pub created_at: Millis,
    pub read_at: Option<Millis>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkRead {
    #[serde(default)]
    pub ids: Vec<Uuid>,
    #[serde(default)]
    pub all: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FontInfo {
    pub family: String,
    pub file: String,
    /// Relative URL, e.g. `/api/v1/fonts/LibertinusSerif-Regular.otf`.
    pub url: String,
}
