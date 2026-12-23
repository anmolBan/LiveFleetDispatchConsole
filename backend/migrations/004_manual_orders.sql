-- The dispatcher who created an order by hand. Null for orders from the simulator.
ALTER TABLE orders ADD COLUMN created_by int REFERENCES dispatchers;
