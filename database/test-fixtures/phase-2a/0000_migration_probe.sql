CREATE TABLE phase_2a_migration_probe (
    id INTEGER PRIMARY KEY,
    ready INTEGER NOT NULL DEFAULT 1 CHECK (ready IN (0, 1))
);
