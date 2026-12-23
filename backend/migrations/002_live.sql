-- The simulation being shown: the running one, or the last one that finished.
CREATE VIEW current_run AS SELECT * FROM runs ORDER BY id DESC LIMIT 1;

-- An order as dispatchers see it, with its driver if it has one.
CREATE VIEW order_view AS
SELECT o.id, o.run_id, o.deadline, o.created_at,
       jsonb_build_object(
         'id', o.id,
         'code', o.code,
         'pickup', jsonb_build_array(ST_X(o.pickup::geometry), ST_Y(o.pickup::geometry)),
         'pickupName', o.pickup_name,
         'dropoff', jsonb_build_array(ST_X(o.dropoff::geometry), ST_Y(o.dropoff::geometry)),
         'dropoffName', o.dropoff_name,
         'zoneName', z.name,
         'deadline', o.deadline,
         'eta', o.eta,
         'deliveredAt', o.delivered_at,
         'status', o.status,
         'assignmentStatus', a.status,
         'driverId', a.driver_id
       ) AS view
FROM orders o
LEFT JOIN zones z ON z.id = o.zone_id
LEFT JOIN assignments a ON a.order_id = o.id AND a.status IN ('offered', 'accepted', 'completed');

CREATE INDEX assignments_by_order ON assignments (order_id);
