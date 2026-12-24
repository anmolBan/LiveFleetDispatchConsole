ALTER TABLE incidents
  ADD COLUMN place text NOT NULL,
  -- True when it happened where the driver was. False when they reported something farther away.
  ADD COLUMN on_spot boolean NOT NULL,
  -- True when the driver did not say how long, so the usual delay for this type was used.
  ADD COLUMN delay_estimated boolean NOT NULL;
CREATE INDEX incidents_active ON incidents (run_id) WHERE status = 'active';

-- The part of the ETA that comes from incidents. Kept apart, so it can be changed or taken away again.
ALTER TABLE orders ADD COLUMN delay_s int NOT NULL DEFAULT 0;

CREATE OR REPLACE VIEW order_view AS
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
         'delayMinutes', round(o.delay_s / 60.0),
         'incidentIds', (SELECT coalesce(jsonb_agg(io.incident_id ORDER BY io.incident_id), '[]') FROM incident_orders io WHERE io.order_id = o.id),
         'deliveredAt', o.delivered_at,
         'status', o.status,
         'assignmentStatus', a.status,
         'driverId', a.driver_id
       ) AS view
FROM orders o
LEFT JOIN zones z ON z.id = o.zone_id
LEFT JOIN assignments a ON a.order_id = o.id AND a.status IN ('offered', 'accepted', 'completed');
CREATE INDEX incident_orders_by_order ON incident_orders (order_id);

CREATE VIEW incident_view AS
SELECT i.id, i.run_id, i.status, i.action_id,
       jsonb_build_object(
         'id', i.id,
         'type', i.type,
         'place', i.place,
         'position', jsonb_build_array(ST_X(i.position::geometry), ST_Y(i.position::geometry)),
         'radiusM', i.radius_m,
         'delayMinutes', round(i.delay_s / 60.0),
         'delayEstimated', i.delay_estimated,
         'driverId', i.driver_id,
         'source', i.source,
         'transcript', i.transcript,
         'createdAt', i.created_at,
         'status', i.status
       ) AS view
FROM incidents i;
