//! A minimal browser-like HTTP client: session cookie plus `X-Quire-CSRF`.

use reqwest::Method;
use reqwest::header::{COOKIE, SET_COOKIE};
use serde_json::{Value, json};

#[derive(Clone)]
pub struct Api {
    /// Server origin, e.g. `http://127.0.0.1:39500`.
    pub origin: String,
    pub http: reqwest::Client,
    pub cookie: Option<String>,
    pub csrf: Option<String>,
}

pub struct Res {
    pub status: u16,
    pub body: Value,
}

impl Res {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// `Err` with status and body unless 2xx.
    pub fn check(self, what: &str) -> Result<Value, String> {
        if self.ok() {
            Ok(self.body)
        } else {
            Err(format!("{what}: {} {}", self.status, self.body))
        }
    }
}

impl Api {
    pub fn new(origin: &str) -> Api {
        Api {
            origin: origin.trim_end_matches('/').to_owned(),
            http: reqwest::Client::builder()
                .pool_max_idle_per_host(4)
                .build()
                .expect("http client"),
            cookie: None,
            csrf: None,
        }
    }

    pub fn url(&self, path: &str) -> String {
        format!("{}/api/v1{path}", self.origin)
    }

    /// A request with cookie (and CSRF for non-GET) on `/api/v1<path>`.
    pub fn request(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        let safe = method == Method::GET;
        let mut req = self.http.request(method, self.url(path));
        if let Some(cookie) = &self.cookie {
            req = req.header(COOKIE, cookie);
        }
        if let (false, Some(csrf)) = (safe, &self.csrf) {
            req = req.header("X-Quire-CSRF", csrf);
        }
        req
    }

    pub async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Res, String> {
        let mut req = self.request(method, path);
        if let Some(body) = body {
            req = req.json(&body);
        }
        let res = req.send().await.map_err(|e| format!("{path}: {e}"))?;
        Ok(self.read(res, path).await?.0)
    }

    async fn read(
        &self,
        res: reqwest::Response,
        path: &str,
    ) -> Result<(Res, Option<String>), String> {
        let status = res.status().as_u16();
        let cookie = res
            .headers()
            .get_all(SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .find(|v| v.starts_with("quire_session="))
            .and_then(|v| v.split(';').next())
            .map(str::to_owned);
        let text = res.text().await.map_err(|e| format!("{path}: {e}"))?;
        let body = if text.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text).unwrap_or(Value::String(text))
        };
        Ok((Res { status, body }, cookie))
    }

    pub async fn get(&self, path: &str) -> Result<Res, String> {
        self.send(Method::GET, path, None).await
    }

    pub async fn post(&self, path: &str, body: Value) -> Result<Res, String> {
        self.send(Method::POST, path, Some(body)).await
    }

    /// Signs in (or registers) and keeps cookie and CSRF; returns the `AuthState`.
    async fn sign_in(&mut self, path: &str, body: Value) -> Result<Value, String> {
        let res = self
            .http
            .post(self.url(path))
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("{path}: {e}"))?;
        let (res, cookie) = self.read(res, path).await?;
        let state = res.check(path)?;
        self.cookie = Some(cookie.ok_or_else(|| format!("{path}: no session cookie"))?);
        self.csrf = state["csrf"].as_str().map(str::to_owned);
        Ok(state)
    }

    pub async fn login(&mut self, email: &str, password: &str) -> Result<Value, String> {
        self.sign_in(
            "/auth/login",
            json!({ "email": email, "password": password }),
        )
        .await
    }

    pub async fn register(
        &mut self,
        token: &str,
        email: &str,
        name: &str,
        password: &str,
    ) -> Result<Value, String> {
        self.sign_in(
            "/auth/register",
            json!({ "inviteToken": token, "email": email, "name": name, "password": password }),
        )
        .await
    }
}

/// The token at the end of an invite link.
pub fn token_of(link: &str) -> &str {
    link.rsplit('/').next().unwrap_or(link)
}
