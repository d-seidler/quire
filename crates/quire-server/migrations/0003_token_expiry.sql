ALTER TABLE access_tokens ADD COLUMN expires_at timestamptz;
UPDATE access_tokens SET expires_at = created_at + interval '90 days';
ALTER TABLE access_tokens
    ALTER COLUMN expires_at SET NOT NULL,
    ALTER COLUMN expires_at SET DEFAULT (now() + interval '90 days');

ALTER TABLE login_failures ALTER COLUMN client_ip DROP NOT NULL;
ALTER TABLE login_failures ALTER COLUMN email DROP NOT NULL;
ALTER TABLE login_failures ADD COLUMN kind text NOT NULL DEFAULT 'login';
CREATE INDEX login_failures_at ON login_failures (at);

CREATE TABLE member_lookup_failures (
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX member_lookup_failures_user_at ON member_lookup_failures (user_id, at);
CREATE INDEX member_lookup_failures_at ON member_lookup_failures (at);
