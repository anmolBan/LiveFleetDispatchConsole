// Drivable roads of central Bengaluru, a little larger than the delivery zones.
[out:xml][timeout:170][maxsize:536870912][bbox:12.89,77.51,13.05,77.69];
way[highway~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$"]->.roads;
(
  .roads;
  node(w.roads);
  relation(bw.roads)[type=restriction];
);
out body;
