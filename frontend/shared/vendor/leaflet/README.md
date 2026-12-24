# leaflet, served by MARP itself

Leaflet, the map library the dashboard home and the Dive map draw their maps with. MARP must work with no internet access, so every library a page uses is kept here and
loaded from `/shared/vendor/leaflet/`, never from a CDN.

**Do not edit these files by hand.** `VERSION` records which release is installed; editing the
files makes that record false, and it is the only way to know what was served.

## Updating

```bash
npm pack leaflet@<version>
tar -xzf leaflet-<version>.tgz
```

Copy the same files from the package into this folder, keep its licence beside them, write the
version to `VERSION`, then open the pages that use it and check they still work.

## What is here

`leaflet.css`, `leaflet.js` and `images/` (the marker and layer icons its stylesheet points at) from the package's `dist/`, its BSD-2-Clause `LICENSE`, and `VERSION`.
