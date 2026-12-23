-- Every GPS reading rewrites its driver_state row. Kept inside the row, a route of several kB is
-- copied each time, and the table grew to 26 MB for 8 drivers. Stored outside, it stays where it is.
-- The spare room lets PostgreSQL reuse the space of old row versions right away.
ALTER TABLE driver_state ALTER COLUMN route SET STORAGE EXTERNAL;
ALTER TABLE driver_state SET (toast_tuple_target = 128, fillfactor = 50);
