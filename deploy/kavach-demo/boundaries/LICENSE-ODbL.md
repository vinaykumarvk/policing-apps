# Licence notice: ap-districts.osm.geojson

Contains information from OpenStreetMap (https://www.openstreetmap.org), which is made available under the
Open Database License (ODbL) 1.0: https://opendatacommons.org/licenses/odbl/1-0/

Attribution: **© OpenStreetMap contributors**

`ap-districts.osm.geojson` is a Derived Database of OpenStreetMap data. It was built from the OSM snapshot of
2026-02-01T00:00:00Z, fetched through the Overpass API, with the scripts in this directory. Those scripts simplify the
polygons and map them to police hierarchy node paths. Under the ODbL share-alike terms, this derived database is
licensed under ODbL-1.0. Any public use of it, or of a database derived from it, must:
- keep this attribution;
- offer the derived database, or the means to recreate it (`fetch-osm-boundaries.sh` and `transform.sh`), under ODbL-1.0.

The pipeline scripts in this directory are part of the repository and follow the repository's licence. The ODbL covers
the data only.
