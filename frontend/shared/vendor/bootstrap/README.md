# bootstrap, served by MARP itself

Bootstrap, which the legacy dashboard pages (home, Dive map, admin, user activity and hours) are built on. MARP must work with no internet access, so every library a page uses is kept here and
loaded from `/shared/vendor/bootstrap/`, never from a CDN.

**Do not edit these files by hand.** `VERSION` records which release is installed; editing the
files makes that record false, and it is the only way to know what was served.

## Updating

```bash
npm pack bootstrap@<version>
tar -xzf bootstrap-<version>.tgz
```

Copy the same files from the package into this folder, keep its licence beside them, write the
version to `VERSION`, then open the pages that use it and check they still work.

## What is here

`bootstrap.min.css` and `bootstrap.bundle.min.js` from the package's `dist/`, its MIT `LICENSE`, and `VERSION`.
