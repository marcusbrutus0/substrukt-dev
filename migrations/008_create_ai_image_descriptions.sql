-- Write with AI: one description per image, made once and reused.
CREATE TABLE IF NOT EXISTS ai_image_descriptions (
    app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    hash TEXT NOT NULL,
    description TEXT NOT NULL,
    model TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (app_id, hash)
);
