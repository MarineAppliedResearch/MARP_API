# Reference data served by MARP itself

MARP must work with no internet access, so map reference data that pages need is kept here and
served from `/shared/data/`, never fetched from an outside service at run time.

## `ca-mpa-boundaries.geojson`

California's Marine Protected Areas: CDFW's official boundaries, dataset ds582
(`biosds582_fpu`), all 155 areas. The Dive map draws them as a layer and uses them to place
sites no survey file gave a designation (`frontend/apps/dashboard/mpa-at.js`).

Downloaded 2026-12-21 with the same query the Dive map used to make live:

```
https://services2.arcgis.com/Uq9r85Potqm3MfRV/arcgis/rest/services/biosds582_fpu/FeatureServer/0/query?where=1%3D1&outFields=NAME,FULLNAME,Type,Study_Regi,Area_sq_mi&outSR=4326&maxAllowableOffset=0.0002&geometryPrecision=5&f=geojson
```

To refresh it when CDFW changes a boundary, run that query again (it needs the internet, once)
and replace the file. Check the response does not say `exceededTransferLimit`.
