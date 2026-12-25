-- quire-server schema v1. Contract: crates/quire-server/src/lib.rs.
-- Later waves add their own files (0002_*.sql, ...); never edit a released migration.

CREATE TABLE users (
    id            uuid PRIMARY KEY,
    email         text NOT NULL,
    name          text NOT NULL,
    color         text NOT NULL,              -- CSS colour for cursors and review
    password_hash text,                        -- argon2id PHC string; NULL = SSO-only account
    is_admin      boolean NOT NULL DEFAULT false,
    locale        text NOT NULL DEFAULT 'de',  -- 'de' | 'en'
    disabled      boolean NOT NULL DEFAULT false,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower ON users (lower(email));

-- Logins of external identity providers (OIDC/SAML later). Unused in v1.
CREATE TABLE identities (
    provider   text NOT NULL,
    subject    text NOT NULL,
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, subject)
);

CREATE TABLE sessions (
    id_hash    text PRIMARY KEY,               -- sha256 hex of the cookie value
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    csrf       text NOT NULL,
    user_agent text,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_seen  timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

-- Personal access tokens (desktop app, scripts): `Authorization: Bearer qt_...`.
CREATE TABLE access_tokens (
    id         uuid PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name       text NOT NULL,
    token_hash text NOT NULL UNIQUE,           -- sha256 hex
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used  timestamptz
);

-- Invitations to create an account (registration "closed"/"invite").
CREATE TABLE account_invites (
    id          uuid PRIMARY KEY,
    token_hash  text NOT NULL UNIQUE,
    email       text,                          -- NULL = any address
    make_admin  boolean NOT NULL DEFAULT false,
    created_by  uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz,
    used_by     uuid REFERENCES users (id) ON DELETE SET NULL
);

-- Failed logins for rate limiting and lockout.
CREATE TABLE login_failures (
    email     text NOT NULL,                   -- lower-cased
    client_ip text NOT NULL,
    at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX login_failures_email ON login_failures (email, at);
CREATE INDEX login_failures_ip ON login_failures (client_ip, at);

CREATE TABLE projects (
    id         uuid PRIMARY KEY,
    name       text NOT NULL,
    owner_id   uuid NOT NULL REFERENCES users (id),
    main_file  text,
    size_bytes bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz                     -- soft delete; files are purged later
);

CREATE TYPE project_role AS ENUM ('read', 'review', 'edit', 'owner');

CREATE TABLE project_members (
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role       project_role NOT NULL,
    added_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user ON project_members (user_id);
-- Exactly one owner per project.
CREATE UNIQUE INDEX project_one_owner ON project_members (project_id) WHERE role = 'owner';

CREATE TABLE project_invites (
    id         uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    token_hash text NOT NULL UNIQUE,
    role       project_role NOT NULL CHECK (role <> 'owner'),
    email      text,
    created_by uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    max_uses   integer,                        -- NULL = unlimited until expiry
    uses       integer NOT NULL DEFAULT 0
);

-- Who did what (admin actions, sharing, deletes). Never read by the app logic.
CREATE TABLE audit_log (
    id         bigserial PRIMARY KEY,
    at         timestamptz NOT NULL DEFAULT now(),
    user_id    uuid,
    project_id uuid,
    action     text NOT NULL,
    detail     jsonb NOT NULL DEFAULT '{}'
);
