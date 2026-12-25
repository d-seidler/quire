//! Server configuration (CONTRACT for the field names; wave 1 implements loading).
//!
//! Sources, later ones win: built-in defaults, TOML file (`--config <file>`), environment
//! variables `QUIRE_<FIELD>` in upper case (`QUIRE_DATABASE_URL`, `QUIRE_PUBLIC_URL`, ...;
//! limits as `QUIRE_LIMITS_<FIELD>`), command-line flags of `serve`.

use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

use serde::Deserialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Registration {
    /// Only admins create accounts (account invites). Default.
    #[default]
    Closed,
    /// Anyone with an account invite, or (later) a project invite, may register.
    Invite,
    /// Anyone may register.
    Open,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Limits {
    pub max_project_bytes: u64,
    pub max_file_bytes: u64,
    pub max_upload_bytes: u64,
    pub max_projects_per_user: u32,
    pub max_ws_per_user: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_project_bytes: 500 << 20,
            max_file_bytes: 100 << 20,
            max_upload_bytes: 200 << 20,
            max_projects_per_user: 200,
            max_ws_per_user: 64,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub bind: SocketAddr,
    /// External origin without trailing slash, e.g. `https://box.tail1234.ts.net`.
    pub public_url: String,
    /// Allowed origins for cross-origin API clients.
    pub cors_origins: Vec<String>,
    /// `postgres://user@host:port/db`.
    pub database_url: String,
    /// Projects (`projects/<id>/`), package cache (`packages/`), trash (`trash/`).
    pub data_dir: PathBuf,
    /// The built web app (`dist-web/`). Missing folder: only the API is served.
    pub web_dir: PathBuf,
    /// Extra fonts for the browser compiler (`*.ttf`, `*.otf`, `*.ttc`), optional.
    pub fonts_dir: Option<PathBuf>,
    pub registration: Registration,
    /// Take the client IP from `X-Forwarded-For` when the peer is loopback.
    pub trust_proxy: bool,
    /// Further proxies (exact addresses, e.g. a reverse proxy in another container) whose
    /// `X-Forwarded-For` is used like that of a loopback peer. Needs `trust_proxy`.
    pub trusted_proxies: Vec<IpAddr>,
    /// Optional bearer credential for Prometheus scrapes.
    pub metrics_token: Option<String>,
    /// Where Typst packages come from.
    pub package_upstream: String,
    /// Automatic history snapshot after this many seconds without changes.
    pub history_idle_secs: u64,
    pub limits: Limits,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1:39500".parse().unwrap(),
            public_url: "http://127.0.0.1:39500".into(),
            cors_origins: vec!["tauri://localhost".into(), "http://tauri.localhost".into()],
            database_url: "postgres://quire@localhost:5432/quire".into(),
            data_dir: "/var/lib/quire".into(),
            web_dir: "dist-web".into(),
            fonts_dir: None,
            registration: Registration::Closed,
            trust_proxy: true,
            trusted_proxies: Vec::new(),
            metrics_token: None,
            package_upstream: "https://packages.typst.org".into(),
            history_idle_secs: 120,
            limits: Limits::default(),
        }
    }
}

impl Config {
    /// True when cookies get the `Secure` flag.
    pub fn secure_cookies(&self) -> bool {
        self.public_url.starts_with("https://")
    }

    /// Defaults, then the TOML `file`, then `QUIRE_*` environment variables.
    pub fn load(file: Option<&Path>) -> Result<Config, String> {
        let mut config = match file {
            Some(path) => {
                let text = std::fs::read_to_string(path)
                    .map_err(|e| format!("{}: {e}", path.display()))?;
                toml::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?
            }
            None => Config::default(),
        };
        config.apply_env(|key| std::env::var(key).ok())?;
        config.normalize();
        Ok(config)
    }

    /// Overrides fields from `QUIRE_<FIELD>` / `QUIRE_LIMITS_<FIELD>` variables.
    pub fn apply_env(&mut self, get: impl Fn(&str) -> Option<String>) -> Result<(), String> {
        fn parse<T: std::str::FromStr>(key: &str, value: &str) -> Result<T, String> {
            value
                .trim()
                .parse()
                .map_err(|_| format!("{key}: invalid value {value:?}"))
        }
        let var = |name: &str| {
            let key = format!("QUIRE_{name}");
            get(&key).map(|v| (key, v))
        };
        if let Some((k, v)) = var("BIND") {
            self.bind = parse(&k, &v)?;
        }
        if let Some((_, v)) = var("PUBLIC_URL") {
            self.public_url = v;
        }
        if let Some((_, v)) = var("CORS_ORIGINS") {
            self.cors_origins = v
                .split(',')
                .map(str::trim)
                .filter(|origin| !origin.is_empty())
                .map(str::to_owned)
                .collect();
        }
        if let Some((_, v)) = var("DATABASE_URL") {
            self.database_url = v;
        }
        if let Some((_, v)) = var("DATA_DIR") {
            self.data_dir = v.into();
        }
        if let Some((_, v)) = var("WEB_DIR") {
            self.web_dir = v.into();
        }
        if let Some((_, v)) = var("FONTS_DIR") {
            self.fonts_dir = (!v.is_empty()).then(|| v.into());
        }
        if let Some((k, v)) = var("REGISTRATION") {
            self.registration = match v.trim().to_ascii_lowercase().as_str() {
                "closed" => Registration::Closed,
                "invite" => Registration::Invite,
                "open" => Registration::Open,
                _ => return Err(format!("{k}: expected closed, invite or open")),
            };
        }
        if let Some((k, v)) = var("TRUST_PROXY") {
            self.trust_proxy = match v.trim().to_ascii_lowercase().as_str() {
                "1" | "true" | "yes" | "on" => true,
                "0" | "false" | "no" | "off" => false,
                _ => return Err(format!("{k}: expected true or false")),
            };
        }
        if let Some((k, v)) = var("TRUSTED_PROXIES") {
            self.trusted_proxies = v
                .split(',')
                .filter(|ip| !ip.trim().is_empty())
                .map(|ip| parse(&k, ip))
                .collect::<Result<_, _>>()?;
        }
        if let Some((_, v)) = var("PACKAGE_UPSTREAM") {
            self.package_upstream = v;
        }
        if let Some((_, v)) = var("METRICS_TOKEN") {
            self.metrics_token = (!v.is_empty()).then_some(v);
        }
        if let Some((k, v)) = var("HISTORY_IDLE_SECS") {
            self.history_idle_secs = parse(&k, &v)?;
        }
        let limits = &mut self.limits;
        if let Some((k, v)) = var("LIMITS_MAX_PROJECT_BYTES") {
            limits.max_project_bytes = parse(&k, &v)?;
        }
        if let Some((k, v)) = var("LIMITS_MAX_FILE_BYTES") {
            limits.max_file_bytes = parse(&k, &v)?;
        }
        if let Some((k, v)) = var("LIMITS_MAX_UPLOAD_BYTES") {
            limits.max_upload_bytes = parse(&k, &v)?;
        }
        if let Some((k, v)) = var("LIMITS_MAX_PROJECTS_PER_USER") {
            limits.max_projects_per_user = parse(&k, &v)?;
        }
        if let Some((k, v)) = var("LIMITS_MAX_WS_PER_USER") {
            limits.max_ws_per_user = parse(&k, &v)?;
        }
        Ok(())
    }

    /// `public_url` without trailing slash. Call again after command-line overrides.
    pub fn normalize(&mut self) {
        let trimmed = self.public_url.trim().trim_end_matches('/').len();
        self.public_url = self.public_url.trim()[..trimmed].to_owned();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metrics_token_can_be_set_or_cleared_by_env() {
        let mut config: Config = toml::from_str("metrics_token = 'file-secret'").unwrap();
        assert_eq!(config.metrics_token.as_deref(), Some("file-secret"));
        config
            .apply_env(|key| (key == "QUIRE_METRICS_TOKEN").then(|| "env-secret".into()))
            .unwrap();
        assert_eq!(config.metrics_token.as_deref(), Some("env-secret"));
        config
            .apply_env(|key| (key == "QUIRE_METRICS_TOKEN").then(String::new))
            .unwrap();
        assert_eq!(config.metrics_token, None);
    }

    #[test]
    fn cors_origins_from_config_and_env() {
        assert_eq!(
            Config::default().cors_origins,
            ["tauri://localhost", "http://tauri.localhost"]
        );
        let mut config: Config =
            toml::from_str("cors_origins = ['https://desktop.example']").unwrap();
        assert_eq!(config.cors_origins, ["https://desktop.example"]);
        config
            .apply_env(|key| {
                (key == "QUIRE_CORS_ORIGINS")
                    .then(|| " tauri://localhost, , http://tauri.localhost ".into())
            })
            .unwrap();
        assert_eq!(config.cors_origins, Config::default().cors_origins);
        config
            .apply_env(|key| (key == "QUIRE_CORS_ORIGINS").then(String::new))
            .unwrap();
        assert!(config.cors_origins.is_empty());
    }

    #[test]
    fn trusted_proxies_from_config_and_env() {
        assert!(Config::default().trusted_proxies.is_empty());
        let mut config: Config = toml::from_str("trusted_proxies = ['10.0.0.2']").unwrap();
        assert_eq!(
            config.trusted_proxies,
            ["10.0.0.2".parse::<IpAddr>().unwrap()]
        );
        let env = |value: &'static str| {
            move |key: &str| (key == "QUIRE_TRUSTED_PROXIES").then(|| value.to_string())
        };
        config.apply_env(env(" 10.214.74.2, fd00::2 ,")).unwrap();
        assert_eq!(
            config.trusted_proxies,
            ["10.214.74.2", "fd00::2"].map(|ip| ip.parse::<IpAddr>().unwrap())
        );
        // Networks and names are refused instead of being ignored.
        assert!(config.apply_env(env("10.0.0.0/8")).is_err());
        config.apply_env(env("")).unwrap();
        assert!(config.trusted_proxies.is_empty());
    }

    #[test]
    fn file_then_env() {
        let mut config: Config = toml::from_str(
            "public_url = \"https://box.example/\"\nregistration = \"invite\"\n[limits]\nmax_projects_per_user = 3\n",
        )
        .unwrap();
        assert_eq!(config.registration, Registration::Invite);
        let env = |k: &str| match k {
            "QUIRE_BIND" => Some("0.0.0.0:8080".to_string()),
            "QUIRE_TRUST_PROXY" => Some("false".to_string()),
            "QUIRE_LIMITS_MAX_PROJECT_BYTES" => Some("1000".to_string()),
            _ => None,
        };
        config.apply_env(env).unwrap();
        config.normalize();
        assert_eq!(config.public_url, "https://box.example");
        assert_eq!(config.bind.port(), 8080);
        assert!(!config.trust_proxy);
        assert_eq!(config.limits.max_project_bytes, 1000);
        assert_eq!(config.limits.max_projects_per_user, 3);
        assert!(
            config
                .apply_env(|k| (k == "QUIRE_REGISTRATION").then(|| "maybe".to_string()))
                .is_err()
        );
        assert!(toml::from_str::<Config>("nope = 1").is_err());
    }

    #[test]
    fn load_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("quire.toml");
        std::fs::write(
            &path,
            "bind = \"127.0.0.1:4000\"\npublic_url = \"http://box:4000///\"\ndata_dir = \"/srv/quire\"\n",
        )
        .unwrap();
        let config = Config::load(Some(&path)).unwrap();
        assert_eq!(config.bind.port(), 4000);
        assert_eq!(config.public_url, "http://box:4000");
        assert_eq!(config.data_dir, PathBuf::from("/srv/quire"));
        assert!(Config::load(Some(&dir.path().join("missing.toml"))).is_err());
    }
}
