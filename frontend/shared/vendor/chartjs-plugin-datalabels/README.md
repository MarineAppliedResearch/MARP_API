# chartjs-plugin-datalabels, served by MARP itself

The Chart.js plugin the dashboard home draws value labels with. MARP must work with no internet access, so every library a page uses is kept here and
loaded from `/shared/vendor/chartjs-plugin-datalabels/`, never from a CDN.

**Do not edit these files by hand.** `VERSION` records which release is installed; editing the
files makes that record false, and it is the only way to know what was served.

## Updating

```bash
npm pack chartjs-plugin-datalabels@<version>
tar -xzf chartjs-plugin-datalabels-<version>.tgz
```

Copy the same files from the package into this folder, keep its licence beside them, write the
version to `VERSION`, then open the pages that use it and check they still work.

## What is here

`chartjs-plugin-datalabels.min.js` from the package's `dist/`, its MIT `LICENSE.md`, and `VERSION`.
