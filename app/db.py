"""SQLite storage. One connection per call keeps things thread-safe for the
background detection jobs."""

import sqlite3
from contextlib import contextmanager

from . import config

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'operator')),
    active INTEGER NOT NULL DEFAULT 1,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mission (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    start_lat REAL, start_lng REAL,
    end_lat REAL, end_lng REAL,
    origin_lat REAL, origin_lng REAL,
    reached_start INTEGER NOT NULL DEFAULT 0,
    max_progress REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'idle',
    started_at REAL
);
CREATE TABLE IF NOT EXISTS positions (
    id INTEGER PRIMARY KEY,
    lat REAL NOT NULL, lng REAL NOT NULL,
    accuracy REAL, heading REAL, speed REAL,
    user_id INTEGER,
    ts REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS markers (
    id INTEGER PRIMARY KEY,
    lat REAL NOT NULL, lng REAL NOT NULL,
    label TEXT NOT NULL,
    score REAL,
    hits INTEGER NOT NULL DEFAULT 1,
    source TEXT,
    crop TEXT,
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL,
    created_by INTEGER
);
CREATE INDEX IF NOT EXISTS markers_expiry ON markers(expires_at);
CREATE TABLE IF NOT EXISTS routes (
    id INTEGER PRIMARY KEY,
    status TEXT NOT NULL,              -- active, complete, abandoned
    started_at REAL NOT NULL,
    ended_at REAL,
    started_by INTEGER,
    start_lat REAL, start_lng REAL, end_lat REAL, end_lng REAL,
    strip_length_m REAL,
    mine_type TEXT, atm REAL, apm REAL, time_gap INTEGER, frontage_m REAL,
    canister TEXT,
    total_240 INTEGER, total_243 INTEGER, loaded_240 INTEGER, loaded_243 INTEGER,
    fired_240 INTEGER NOT NULL DEFAULT 0, fired_243 INTEGER NOT NULL DEFAULT 0,
    covered REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    filename TEXT,
    status TEXT NOT NULL,
    progress REAL NOT NULL DEFAULT 0,
    message TEXT,
    detections INTEGER NOT NULL DEFAULT 0,
    markers INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    created_by INTEGER
);
CREATE TABLE IF NOT EXISTS mine_reports (
    id INTEGER PRIMARY KEY,
    serial TEXT UNIQUE NOT NULL,
    category TEXT NOT NULL,           -- e.g. ATM-1, APM-3: numbered per label
    label TEXT NOT NULL,              -- ATM or APM
    identification TEXT,              -- matched reference picture / model name
    lat REAL NOT NULL, lng REAL NOT NULL,
    score REAL, hits INTEGER NOT NULL DEFAULT 1,
    source TEXT,                      -- video filename this mine was first detected from
    crop TEXT,
    created_at REAL NOT NULL,         -- first detected
    self_destruct_at REAL,            -- scheduled self-destruct time, kept even after it passes
    last_confirmed_at REAL,           -- last time this mine was actually re-detected
    last_checked_at REAL,             -- last time a survey's flight path covered this location
    marker_id INTEGER,                -- the live map marker, while it still exists (pre-expiry)
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'self_destructed', 'not_detected')),
    created_by INTEGER
);
CREATE INDEX IF NOT EXISTS mine_reports_status ON mine_reports(status);
CREATE TABLE IF NOT EXISTS comparisons (
    id INTEGER PRIMARY KEY,
    job_id TEXT,                      -- the detection job (new video) this comparison ran for
    source TEXT,                      -- that video's filename
    created_at REAL NOT NULL,
    new_count INTEGER NOT NULL DEFAULT 0  -- newly detected mines in this same job
);
CREATE TABLE IF NOT EXISTS comparison_items (
    id INTEGER PRIMARY KEY,
    comparison_id INTEGER NOT NULL REFERENCES comparisons(id) ON DELETE CASCADE,
    mine_report_id INTEGER NOT NULL REFERENCES mine_reports(id) ON DELETE CASCADE,
    outcome TEXT NOT NULL CHECK (outcome IN ('still_visible', 'self_destructed', 'requires_verification', 'inconclusive')),
    distance_m REAL,       -- distance to the matching new detection, when still_visible
    coverage_ratio REAL    -- how centrally this video's flight path covered the location (0=centre, 1=edge)
);
"""


# Mine-laying parameters chosen from the density-frontage chart, and the
# time the next canister fires while laying.
MISSION_COLUMNS = {
    "mine_type": "TEXT", "atm": "REAL", "apm": "REAL", "time_gap": "INTEGER",
    "fire_next_at": "REAL", "fire_stopped": "TEXT",
    # Set when the end point was placed one frontage from the start along this
    # bearing; NULL when the end point was entered by hand.
    "end_bearing": "REAL",
    # Route record being run (routes.id), and whether the ammunition has
    # been entered for the route that is about to start.
    "route_id": "INTEGER",
    "ammo_ready": "INTEGER",
}

# Detection diagnostics: the best match found (even below the threshold),
# and how many frames were checked or skipped.
JOB_COLUMNS = {
    "best_score": "REAL", "best_time": "REAL", "best_size_px": "INTEGER", "best_crop": "TEXT",
    "frames_checked": "INTEGER", "frames_skipped": "INTEGER",
    "comparison_id": "INTEGER",  # set when this job's flight covered mines from an earlier job
}

# Canister stock per type (handout p. 9: GBL-240 and GBL-243 are the two types in use).
CANISTER_TYPES = ("GBL-240", "GBL-243")
AMMO_KEYS = [f"ammo_{k}_{t[4:]}" for t in CANISTER_TYPES for k in ("total", "loaded", "fired")]


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(config.DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


@contextmanager
def tx():
    conn = connect()
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init() -> None:
    config.ensure_dirs()
    with tx() as c:
        c.execute("PRAGMA journal_mode = WAL")
        c.executescript(SCHEMA)
        c.execute("INSERT OR IGNORE INTO mission (id) VALUES (1)")
        c.execute("INSERT OR IGNORE INTO settings VALUES ('sd_hours', ?)", (str(config.DEFAULT_SD_HOURS),))
        for key in AMMO_KEYS:
            c.execute("INSERT OR IGNORE INTO settings VALUES (?, '0')", (key,))
        c.execute("INSERT OR IGNORE INTO settings VALUES ('speed_tol_pct', '10')")
        c.execute("DELETE FROM settings WHERE key IN ('grid_gzd', 'grid_square', 'total_canisters', 'fired_canisters')")
        # Columns added after the first release.
        have = {r["name"] for r in c.execute("PRAGMA table_info(mission)")}
        for col, decl in MISSION_COLUMNS.items():
            if col not in have:
                c.execute(f"ALTER TABLE mission ADD COLUMN {col} {decl}")
        have = {r["name"] for r in c.execute("PRAGMA table_info(jobs)")}
        for col, decl in JOB_COLUMNS.items():
            if col not in have:
                c.execute(f"ALTER TABLE jobs ADD COLUMN {col} {decl}")


def get_setting(key: str, default: str | None = None) -> str | None:
    with tx() as c:
        row = c.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return row["value"] if row else default


def set_setting(key: str, value) -> None:
    with tx() as c:
        c.execute("INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", (key, str(value)))
