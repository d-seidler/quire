//! Local review identity, stored in the application's configuration directory.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::CmdResult;

/// Own identity, stored per installation in `<config>/user.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: String,
    pub name: String,
    pub color: String,
    /// Always "human" for the app user.
    pub kind: String,
}

const COLORS: &[&str] = &[
    "#2f7ed8", "#d9480f", "#2b8a3e", "#c2255c", "#0b7285", "#e67700", "#5f3dc4", "#495057",
];

fn user_file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("user.json"))
}

pub fn load_user(app: &AppHandle) -> User {
    if let Some(file) = user_file(app)
        && let Ok(text) = std::fs::read_to_string(&file)
        && let Ok(user) = serde_json::from_str::<User>(&text)
    {
        return user;
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let name = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "Ich".into());
    let color = COLORS[(id.as_bytes()[0] as usize) % COLORS.len()].to_string();
    let user = User {
        id,
        name,
        color,
        kind: "human".into(),
    };
    let _ = save_user(app, &user);
    user
}

fn save_user(app: &AppHandle, user: &User) -> CmdResult<()> {
    let file = user_file(app).ok_or("kein Konfigurationsordner")?;
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&file, serde_json::to_string_pretty(user).unwrap()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn local_user(app: AppHandle) -> User {
    load_user(&app)
}

#[tauri::command]
pub fn set_user(app: AppHandle, name: String, color: String) -> CmdResult<User> {
    let name = name.trim();
    if name.is_empty()
        || color.len() != 7
        || !color.starts_with('#')
        || !color[1..].bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("Ungültiger Name oder ungültige Farbe.".into());
    }
    let user = User {
        name: name.into(),
        color,
        ..load_user(&app)
    };
    save_user(&app, &user)?;
    Ok(user)
}
