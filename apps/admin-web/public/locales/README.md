# Bundled language packs

Drop `<locale-code>.json` files here (for example `es-MX.json`) to ship a language with the app.
Vite copies this directory to `apps/admin-web/dist/locales/` at build time; the local server reads it
and merges it with `~/.cpm-harness/locales/` (a user file with the same code overrides the bundled one).
See `docs/languages.md` for the file format, template generator and limitations.
