# chartjs-adapter-date-fns, served by MARP itself

The date adapter the dashboard home's time charts need with Chart.js. MARP must work with no internet access, so every library a page uses is kept here and
loaded from `/shared/vendor/chartjs-adapter-date-fns/`, never from a CDN.

**Do not edit these files by hand.** `VERSION` records which release is installed; editing the
files makes that record false, and it is the only way to know what was served.

## Updating

```bash
npm pack chartjs-adapter-date-fns@<version>
tar -xzf chartjs-adapter-date-fns-<version>.tgz
```

Copy the same files from the package into this folder, keep its licence beside them, write the
version to `VERSION`, then open the pages that use it and check they still work.

## What is here

`chartjs-adapter-date-fns.bundle.min.js` from the package's `dist/` (date-fns bundled in), its MIT `LICENSE.md`, and `VERSION`.
