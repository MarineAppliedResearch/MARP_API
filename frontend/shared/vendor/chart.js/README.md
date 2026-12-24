# chart.js, served by MARP itself

Chart.js, the chart library the dashboard home and the user activity page use. MARP must work with no internet access, so every library a page uses is kept here and
loaded from `/shared/vendor/chart.js/`, never from a CDN.

**Do not edit these files by hand.** `VERSION` records which release is installed; editing the
files makes that record false, and it is the only way to know what was served.

## Updating

```bash
npm pack chart.js@<version>
tar -xzf chart.js-<version>.tgz
```

Copy the same files from the package into this folder, keep its licence beside them, write the
version to `VERSION`, then open the pages that use it and check they still work.

## What is here

`chart.umd.js` from the package's `dist/` (already minified), its MIT `LICENSE.md`, and `VERSION`.
