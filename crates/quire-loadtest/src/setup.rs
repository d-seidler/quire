//! `setup`: accounts (account invite → register) and projects with members, idempotent.
//!
//! Account `i` is `load<i>@loadtest.invalid` and becomes an `edit` member of project
//! `load-<i % projects>`; the admin owns every project. The result goes to a JSON file:
//! `{"password", "users": [{"email", "id"}], "projects": [{"id", "name"}]}`.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use futures_util::{StreamExt, TryStreamExt, stream};
use serde_json::{Value, json};

use crate::api::{Api, token_of};

pub const PASSWORD: &str = "loadtest-password-1";

pub struct SetupArgs<'a> {
    pub origin: &'a str,
    pub admin_email: &'a str,
    pub admin_password: &'a str,
    /// One-time admin link of `quire-server create-admin`; used once to register the admin.
    pub admin_invite: Option<&'a str>,
    pub users: usize,
    pub projects: usize,
    pub out: &'a Path,
}

pub fn email(i: usize) -> String {
    format!("load{i}@loadtest.invalid")
}

pub async fn setup(args: SetupArgs<'_>) -> Result<(), String> {
    let mut admin = Api::new(args.origin);
    if let Some(link) = args.admin_invite {
        admin
            .register(
                token_of(link),
                args.admin_email,
                "Load Admin",
                args.admin_password,
            )
            .await?;
    } else {
        admin.login(args.admin_email, args.admin_password).await?;
    }

    // Accounts: register the missing ones.
    let existing: HashMap<String, String> = admin
        .get("/admin/users")
        .await?
        .check("admin users")?
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|u| {
            Some((
                u["email"].as_str()?.to_owned(),
                u["id"].as_str()?.to_owned(),
            ))
        })
        .collect();
    let missing: Vec<usize> = (0..args.users)
        .filter(|i| !existing.contains_key(&email(*i)))
        .collect();
    eprintln!(
        "setup: {} accounts exist, creating {}",
        args.users - missing.len(),
        missing.len()
    );
    let created: Vec<(String, String)> = stream::iter(missing)
        .map(|i| {
            let admin = admin.clone();
            async move {
                let email = email(i);
                let invite = admin
                    .post("/admin/account-invites", json!({ "email": email }))
                    .await?
                    .check("account invite")?;
                let link = invite["link"].as_str().ok_or("invite without link")?;
                let mut user = Api::new(&admin.origin);
                let state = user
                    .register(token_of(link), &email, &format!("Load {i}"), PASSWORD)
                    .await?;
                let id = state["user"]["id"].as_str().unwrap_or_default().to_owned();
                Ok::<_, String>((email, id))
            }
        })
        .buffer_unordered(16)
        .try_collect()
        .await?;
    let ids: HashMap<String, String> = existing.into_iter().chain(created).collect();

    // Projects of the admin, by name.
    let mut projects: HashMap<String, String> = admin
        .get("/projects")
        .await?
        .check("projects")?
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| Some((p["name"].as_str()?.to_owned(), p["id"].as_str()?.to_owned())))
        .collect();
    let mut list = Vec::new();
    for j in 0..args.projects {
        let name = format!("load-{j}");
        let id = match projects.remove(&name) {
            Some(id) => id,
            None => {
                let p = admin
                    .post("/projects", json!({ "name": name }))
                    .await?
                    .check("create project")?;
                p["id"].as_str().unwrap_or_default().to_owned()
            }
        };
        list.push((name, id));
    }

    // Members: every account of a project that is not yet in it.
    let added: usize = stream::iter(list.iter().enumerate())
        .map(|(j, (_, pid))| {
            let admin = admin.clone();
            let ids = &ids;
            async move {
                let project = admin
                    .get(&format!("/projects/{pid}"))
                    .await?
                    .check("project")?;
                let members: HashSet<String> = project["members"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|m| m["user"]["id"].as_str().map(str::to_owned))
                    .collect();
                let mut added = 0;
                for i in (j..args.users).step_by(args.projects) {
                    let email = email(i);
                    if ids.get(&email).is_some_and(|id| members.contains(id)) {
                        continue;
                    }
                    admin
                        .post(
                            &format!("/projects/{pid}/members"),
                            json!({ "email": email, "role": "edit" }),
                        )
                        .await?
                        .check("add member")?;
                    added += 1;
                }
                Ok::<_, String>(added)
            }
        })
        .buffer_unordered(8)
        .try_fold(0, |a, n| async move { Ok(a + n) })
        .await?;
    eprintln!("setup: {} projects, {added} memberships added", list.len());

    let users: Vec<Value> = (0..args.users)
        .map(|i| {
            let email = email(i);
            json!({ "id": ids.get(&email).cloned().unwrap_or_default(), "email": email })
        })
        .collect();
    let projects: Vec<Value> = list
        .into_iter()
        .map(|(name, id)| json!({ "id": id, "name": name }))
        .collect();
    let file = json!({ "password": PASSWORD, "users": users, "projects": projects });
    std::fs::write(args.out, serde_json::to_vec_pretty(&file).unwrap())
        .map_err(|e| format!("{}: {e}", args.out.display()))?;
    eprintln!("setup: wrote {}", args.out.display());
    Ok(())
}
