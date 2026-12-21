# Tabulator, as the positional processing dashboard uses it

The table library MARP_API#70 names as the candidate for MARP's data table package. The
positional processing dashboard (MARP_API#405) uses it directly until that package exists. Pages
load it from `/shared/vendor/tabulator/`, served by MARP itself, so they work on a machine with
no internet access: MARP loads no library from the internet.

**Do not edit these files by hand.** `VERSION` records which release is installed; editing the
files makes that record false, and it is the only way to know what was served.

## Updating

```bash
npm pack tabulator-tables@<version>
tar -xzf tabulator-tables-<version>.tgz
```

Copy `package/dist/js/tabulator.min.js`, `package/dist/css/tabulator_midnight.min.css` and
`package/LICENSE` here, write the version to `VERSION`, then open the positional processing
dashboard and check its tables draw, sort and edit.

## What is here

| File | Comes from |
| --- | --- |
| `tabulator.min.js` | the npm package's `dist/js/`, the full build |
| `tabulator_midnight.min.css` | the npm package's `dist/css/`; MARP's own colours are laid over it by each page |
| `LICENSE` | the npm package (MIT), which asks for it to travel with the code |
| `VERSION` | written here, the installed release |
