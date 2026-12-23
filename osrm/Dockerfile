FROM ghcr.io/project-osrm/osrm-backend:v26.11.0-debian
COPY bengaluru.osm.gz /data/
# The road network is prepared while building the image, so starting it is instant
RUN gunzip /data/bengaluru.osm.gz \
 && osrm-extract -p /opt/car.lua /data/bengaluru.osm \
 && osrm-partition /data/bengaluru.osrm \
 && osrm-customize /data/bengaluru.osrm \
 && rm /data/bengaluru.osm
EXPOSE 5000
CMD ["osrm-routed", "--algorithm", "mld", "--max-table-size", "1000", "/data/bengaluru.osrm"]
