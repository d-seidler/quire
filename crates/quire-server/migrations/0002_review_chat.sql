-- quire-server schema v2: review index, notifications, project chat. Contract: src/lib.rs.

-- Mirror of the comment threads in the Yjs `review` maps (one row per comment item).
CREATE TABLE comment_threads (
    project_id       uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    id               text NOT NULL,              -- Yjs comment item id
    path             text NOT NULL,
    author_id        uuid REFERENCES users (id) ON DELETE SET NULL,  -- NULL: AI or unknown
    author_name      text NOT NULL,
    author_color     text NOT NULL,
    quote            text NOT NULL,
    text             text NOT NULL,
    created_at       timestamptz NOT NULL,
    resolved_at      timestamptz,                -- NULL = open
    resolved_by      uuid REFERENCES users (id) ON DELETE SET NULL,
    resolved_by_name text,
    last_activity    timestamptz NOT NULL,
    reply_count      integer NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, id)
);
CREATE INDEX comment_threads_activity ON comment_threads (project_id, last_activity DESC);
CREATE INDEX comment_threads_path ON comment_threads (project_id, path);

-- Replies of the threads (Yjs `replies` map).
CREATE TABLE comment_messages (
    project_id  uuid NOT NULL,
    thread_id   text NOT NULL,
    id          text NOT NULL,                   -- Yjs reply id
    author_id   uuid REFERENCES users (id) ON DELETE SET NULL,
    author_name text NOT NULL,
    body        text NOT NULL,
    created_at  timestamptz NOT NULL,
    edited_at   timestamptz,
    PRIMARY KEY (project_id, id),
    FOREIGN KEY (project_id, thread_id) REFERENCES comment_threads (project_id, id) ON DELETE CASCADE
);
CREATE INDEX comment_messages_thread ON comment_messages (project_id, thread_id);

CREATE TABLE notifications (
    id         uuid PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    actor_id   uuid REFERENCES users (id) ON DELETE SET NULL,
    kind       text NOT NULL,                    -- 'mention' | 'reply' | 'shared'
    payload    jsonb NOT NULL,                   -- api::NotificationKind as JSON
    created_at timestamptz NOT NULL DEFAULT now(),
    read_at    timestamptz
);
CREATE INDEX notifications_user ON notifications (user_id, created_at DESC);

CREATE TABLE chat_messages (
    id         uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    author_id  uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    body       text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_messages_project ON chat_messages (project_id, created_at);
