//! Login rate limits, kept in `login_failures` so they hold across nodes.

use std::net::{IpAddr, SocketAddr};
use std::sync::Once;

use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::HeaderMap;
use axum::http::request::Parts;
use sqlx::PgPool;

use crate::config::Config;
use crate::error::{ApiError, ApiResult, ErrorCode};
use crate::state::AppState;

pub const MAX_PER_EMAIL: i64 = 5;
pub const MAX_PER_IP: i64 = 30;

/// The client IP: the peer address, or the first `X-Forwarded-For` entry when `trust_proxy` is
/// set and the peer is loopback or one of `trusted_proxies`.
pub struct ClientIp(pub Option<String>);

impl FromRequestParts<AppState> for ClientIp {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let peer = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|c| c.0.ip());
        Ok(Self(client_ip(&state.config, peer, &parts.headers)))
    }
}

pub fn client_ip(config: &Config, peer: Option<IpAddr>, headers: &HeaderMap) -> Option<String> {
    let peer = peer?.to_canonical();
    let proxy = peer.is_loopback()
        || (config.trust_proxy
            && config
                .trusted_proxies
                .iter()
                .any(|ip| ip.to_canonical() == peer));
    if !proxy {
        return Some(peer.to_string());
    }
    if config.trust_proxy {
        let forwarded = headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(',').next())
            .map(str::trim)
            .and_then(|v| v.parse::<IpAddr>().ok())
            .map(|ip| ip.to_canonical())
            .filter(|ip| !ip.is_loopback());
        if let Some(ip) = forwarded {
            return Some(ip.to_string());
        }
    }
    if config.trust_proxy || !headers.contains_key("x-forwarded-for") {
        static WARN: Once = Once::new();
        WARN.call_once(|| {
            tracing::warn!("proxy without a valid X-Forwarded-For; skipping IP rate limits")
        });
    }
    None
}

/// 429 when the email or the IP has too many recent failures.
pub async fn check(db: &PgPool, email: &str, ip: Option<&str>) -> ApiResult<()> {
    let (by_email, by_ip): (i64, i64) = sqlx::query_as(
        "SELECT
            count(*) FILTER (WHERE email = $1),
            count(*) FILTER (WHERE client_ip = $2)
         FROM login_failures
         WHERE kind = 'login' AND (email = $1 OR client_ip = $2)
           AND at > now() - interval '15 minutes'",
    )
    .bind(email)
    .bind(ip)
    .fetch_one(db)
    .await?;
    if by_email >= MAX_PER_EMAIL || by_ip >= MAX_PER_IP {
        return Err(ApiError::new(
            ErrorCode::RateLimited,
            "too many failed logins, try again later",
        ));
    }
    Ok(())
}

/// Records a failure and drops rows older than a day.
pub async fn record_failure(db: &PgPool, email: &str, ip: Option<&str>) -> ApiResult<()> {
    sqlx::query("INSERT INTO login_failures (email, client_ip) VALUES ($1, $2)")
        .bind(email)
        .bind(ip)
        .execute(db)
        .await?;
    prune(db).await
}

async fn prune(db: &PgPool) -> ApiResult<()> {
    sqlx::query("DELETE FROM login_failures WHERE at < now() - interval '1 day'")
        .execute(db)
        .await?;
    Ok(())
}

pub async fn register(db: &PgPool, ip: Option<String>) -> ApiResult<()> {
    if let Some(ip) = ip {
        let mut tx = db.begin().await?;
        // Serialize the budget check and insert across nodes for this IP.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 17))")
            .bind(&ip)
            .execute(&mut *tx)
            .await?;
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM login_failures
             WHERE kind = 'register' AND client_ip = $1 AND at > now() - interval '15 minutes'",
        )
        .bind(&ip)
        .fetch_one(&mut *tx)
        .await?;
        if count >= MAX_PER_IP {
            return Err(ApiError::new(
                ErrorCode::RateLimited,
                "too many registration attempts, try again later",
            ));
        }
        sqlx::query("INSERT INTO login_failures (kind, client_ip) VALUES ('register', $1)")
            .bind(ip)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        prune(db).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwarded_only_from_loopback() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "203.0.113.7, 10.0.0.1".parse().unwrap());
        let mut config = Config::default();
        let lo: IpAddr = "127.0.0.1".parse().unwrap();
        let other: IpAddr = "198.51.100.2".parse().unwrap();
        assert_eq!(
            client_ip(&config, Some(lo), &headers).as_deref(),
            Some("203.0.113.7")
        );
        assert_eq!(
            client_ip(&config, Some(other), &headers).as_deref(),
            Some("198.51.100.2")
        );
        assert_eq!(client_ip(&config, Some(lo), &HeaderMap::new()), None);
        assert_eq!(client_ip(&config, None, &headers), None);
        headers.insert("x-forwarded-for", "invalid".parse().unwrap());
        assert_eq!(client_ip(&config, Some(lo), &headers), None);
        config.trust_proxy = false;
        headers.insert("x-forwarded-for", "203.0.113.7".parse().unwrap());
        assert_eq!(client_ip(&config, Some(lo), &headers), None);
    }

    #[test]
    fn forwarded_from_listed_proxies_only() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "203.0.113.7".parse().unwrap());
        let proxy: IpAddr = "10.214.74.2".parse().unwrap();
        let mapped: IpAddr = "::ffff:10.214.74.2".parse().unwrap();
        let neighbour: IpAddr = "10.214.74.4".parse().unwrap();
        let mut config = Config {
            trusted_proxies: vec![proxy],
            ..Config::default()
        };
        for peer in [proxy, mapped] {
            assert_eq!(
                client_ip(&config, Some(peer), &headers).as_deref(),
                Some("203.0.113.7")
            );
        }
        assert_eq!(
            client_ip(&config, Some(neighbour), &headers).as_deref(),
            Some("10.214.74.4")
        );
        config.trust_proxy = false;
        assert_eq!(
            client_ip(&config, Some(proxy), &headers).as_deref(),
            Some("10.214.74.2")
        );
    }
}
