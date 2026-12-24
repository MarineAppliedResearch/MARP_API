# Bootstrap Icons, the icon font MARP's pages use

Pages load it from `/shared/vendor/bootstrap-icons/bootstrap-icons.min.css`, served by MARP
itself, so the icons show on a machine with no internet access: MARP loads no library from the
internet. The stylesheet finds its fonts in `fonts/` beside it.

**Do not edit these files by hand.** `VERSION` records which release is installed.

## Updating

```bash
npm pack bootstrap-icons@<version>
tar -xzf bootstrap-icons-<version>.tgz
```

Copy `package/font/bootstrap-icons.min.css`, `package/font/fonts/bootstrap-icons.woff2`,
`package/font/fonts/bootstrap-icons.woff` (into `fonts/`) and `package/LICENSE` here, and write
the version to `VERSION`.

## What is here

| File | Comes from |
| --- | --- |
| `bootstrap-icons.min.css` | the npm package's `font/` |
| `fonts/bootstrap-icons.woff2`, `fonts/bootstrap-icons.woff` | the npm package's `font/fonts/` |
| `LICENSE` | the npm package (MIT), which asks for it to travel with the code |
| `VERSION` | written here, the installed release |
