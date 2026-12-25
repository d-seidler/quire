//! Password hashing: argon2id with default parameters, PHC string in `users.password_hash`.

use std::sync::LazyLock;

use tokio::sync::Semaphore;

use argon2::{Argon2, PasswordHasher, PasswordVerifier};

use crate::error::{ApiError, ApiResult};

pub const MIN_LEN: usize = 10;
const MAX_LEN: usize = 1024;

/// At most this many Argon2 runs at once (19 MiB each): a burst of logins queues instead of
/// growing memory (load test: 200 simultaneous logins took the server from 320 to 1321 MiB).
static SLOTS: LazyLock<Semaphore> = LazyLock::new(|| {
    let cpus = std::thread::available_parallelism().map_or(4, |n| n.get());
    Semaphore::new(cpus.clamp(2, 8))
});

/// Hash compared against when the account does not exist, so both cases cost the same.
static DUMMY: LazyLock<String> =
    LazyLock::new(|| hash_blocking("not a real password").expect("argon2 works"));

fn hash_blocking(password: &str) -> Result<String, String> {
    let salt = super::random_bytes::<16>();
    Argon2::default()
        .hash_password_with_salt(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| e.to_string())
}

fn verify_blocking(password: &str, hash: Option<&str>) -> bool {
    let (hash, known) = match hash {
        Some(h) => (h, true),
        None => (DUMMY.as_str(), false),
    };
    let ok =
        PasswordVerifier::<str>::verify_password(&Argon2::default(), password.as_bytes(), hash)
            .is_ok();
    ok && known
}

/// 400 unless the password has 10..=1024 characters.
pub fn check_new(password: &str) -> ApiResult<()> {
    let n = password.chars().count();
    if n < MIN_LEN {
        return Err(ApiError::invalid(format!(
            "password: at least {MIN_LEN} characters"
        )));
    }
    if n > MAX_LEN {
        return Err(ApiError::invalid("password: too long"));
    }
    Ok(())
}

pub async fn hash(password: &str) -> ApiResult<String> {
    let password = password.to_owned();
    let _slot = SLOTS.acquire().await.map_err(ApiError::internal)?;
    tokio::task::spawn_blocking(move || hash_blocking(&password))
        .await
        .map_err(ApiError::internal)?
        .map_err(ApiError::internal)
}

/// Checks `password` against `hash`; with `None` it still does the hash work and fails.
pub async fn verify(password: &str, hash: Option<String>) -> ApiResult<bool> {
    let password = password.to_owned();
    let _slot = SLOTS.acquire().await.map_err(ApiError::internal)?;
    tokio::task::spawn_blocking(move || verify_blocking(&password, hash.as_deref()))
        .await
        .map_err(ApiError::internal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_and_verify() {
        let h = hash_blocking("correct horse battery").unwrap();
        assert!(h.starts_with("$argon2id$"));
        assert!(verify_blocking("correct horse battery", Some(&h)));
        assert!(!verify_blocking("wrong", Some(&h)));
        assert!(!verify_blocking("not a real password", None));
    }
}
