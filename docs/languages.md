# Languages and translations

CPM-o Desktop ships seven built-in interface languages: Simplified Chinese (`zh-CN`), English (`en`),
French (`fr`), Brazilian Portuguese (`pt-BR`), Russian (`ru`), Japanese (`ja`) and Korean (`ko`). You can add more languages as JSON
packs without rebuilding the application or waiting for a new release.

## Where language packs live

The local server merges two directories (a file in the user directory with the same code overrides the
bundled one):

| Location | Path |
| --- | --- |
| User directory | `~/.cpm-harness/locales/<code>.json` (macOS / Linux; Windows: `%USERPROFILE%\.cpm-harness\locales\<code>.json`). If `CPMO_HOME` (or the legacy `CPM_HARNESS_HOME`) is set, the path is `$CPMO_HOME/locales/<code>.json`. |
| Bundled directory (source tree) | `apps/admin-web/public/locales/<code>.json` |
| Bundled directory (built / packaged app) | `apps/admin-web/dist/locales/<code>.json` (Vite copies the public directory at build time; desktop packages ship `admin-web/dist`). |

- The file name (without `.json`) is the locale code. Codes must match `[A-Za-z0-9][A-Za-z0-9_-]*`
  and may not reuse a built-in code (`zh-CN`, `en`, `fr`, `pt-BR`, `ru`, `ja`, `ko`).
- Each file may be at most 2 MB.
- Files are read on every request: edit a file, refresh the page, and the change takes effect. No restart
  is needed.
- A malformed file is ignored by the interface and reported as unavailable in `GET /api/v1/i18n/locales`
  (`valid: false` plus an error code); it never crashes the server or the page.
- The server exposes read-only endpoints: `GET /api/v1/i18n/locales` (metadata list) and
  `GET /api/v1/i18n/locales/<code>` (the language pack).

## File format

```json
{
  "native": "Español (México)",
  "english": "Spanish (Mexico)",
  "htmlLang": "es-MX",
  "intl": "es-MX",
  "messages": {
    "common": {
      "save": "Guardar",
      "savedVersion": "Guardado (versión v{0})"
    }
  },
  "config": {
    "namespaces": {
      "appearance": { "label": "Apariencia", "description": "…" }
    },
    "fields": {
      "appearance.theme": { "label": "Estilo de la interfaz", "help": "…" }
    }
  }
}
```

- `native` is the name shown in the language menu; `english` is the English name. Both fall back to
  the locale code when omitted or not strings.
- `htmlLang` and `intl` are optional; when omitted they are derived from the locale code. Invalid Intl
  tags fall back to `en`.
- `messages` is required and must be an object with the same nested shape as the built-in message packs.
  String leaves are ordinary translations. Where the built-in pack uses a function (parameterized text),
  write a string template with `{0}`, `{1}`, … placeholders for the 0th, 1st, … argument, for example
  `"Saved (version v{0})"`. Placeholders are replaced with the argument text verbatim.
- Missing keys, wrong value types and extra keys are ignored: the interface falls back to English (`en`),
  then Simplified Chinese (`zh-CN`). An invalid value never breaks the page.
- `config` is optional. It replaces configuration registry labels and help texts using the same
  `namespaces` / `fields` (`namespace.fieldKey`) shape as the built-in overlays. Missing entries fall
  back to the English overlay and then to the server's original Chinese text. Without `config`, the
  English overlay is used for custom locales.
- Other metadata (for example `description`) may be added for your own tracking; unknown top-level keys
  are ignored.

## Generating a template

From a source checkout (no extra dependencies needed; the script uses the workspace `tsx`):

```sh
pnpm i18n:template en --out es-MX.json
```

- The positional language selects the built-in base template: `en` (default), `zh-CN`, `fr`, `pt-BR`, `ru`,
  `ja` or `ko`.
- Without `--out`, the JSON is printed to stdout.
- `--no-config` omits the optional `config` block.
- The generated file is already valid: edit `native` / `english` (and `htmlLang` / `intl` if needed),
  translate the strings, keep the `{0}` placeholders, save it as `<code>.json` (for example `es-MX.json`)
  and copy it to `~/.cpm-harness/locales/`. To ship it with the app, put it in
  `apps/admin-web/public/locales/`.

## Selecting and automatic detection

- A valid pack appears in the language menu (Language switcher in onboarding and Settings › Appearance ›
  Language) under its `native` name. Select it directly, or open the app with `?lang=<code>` (for example
  `?lang=es-MX`); the preference is stored in `localStorage` (`cpm-admin.locale`).
- With **Follow system** (the default), the interface inspects `navigator.languages` (the system
  language list in the desktop app) in order. For each tag it tries:
  1. exact custom locale match, case-insensitive (`es-MX` matches `es-MX` / `es-mx` / `es_MX`);
  2. exact built-in code, case-insensitive (a `pt-BR` system keeps the built-in `pt-BR` when a `pt-PT`
     pack is installed);
  3. custom locale with the same primary language subtag (`es-ES` or plain `es` selects an `es-*`
     custom pack such as `es-MX` when one is installed);
  4. built-in languages (`zh-*` → `zh-CN`, `en`, `fr`, `pt-*` → `pt-BR`, `ru`, `ja`, `ko`);
  5. if nothing matches, English.
- Language packs load asynchronously after startup. If loading a pack changes the result (for example
  the system is `es-ES` and `es-MX` was not available during the first frame), the interface switches
  automatically and updates `<html lang>`, antd's locale and all texts. If there are no custom packs,
  behavior is identical to earlier releases.

## Limitations

- **Conditional messages.** Built-in message functions sometimes choose between branches (singular /
  plural, boolean options, empty-value checks). A JSON template can only hold one string, so the
  template generator keeps one branch (usually the plural or truthy branch) and the loaded function always
  returns that template with placeholders substituted. This works for simple parameterized text; for
  counts or booleans you may need neutral wording. Complex cases in the built-in packs include plural
  forms (`{0} tool calls`), optional suffixes, and array-joined lists — review and adapt these strings
  manually if the wording matters.
- **Component library strings.** antd's own strings (date picker, pagination, empty states) have no custom
  translation and fall back to English (`en_US`) for custom locales.
- **Server-provided text.** Texts returned by the server (for example readiness check details) stay in
  their original language, as with the built-in translations.
- **Tool prompts** are intentionally not translated; their built-in English overlay is used for custom
  locales.
- **Model and ASR languages.** A language pack only translates the interface; it does not change what the
  voice model understands or speaks, nor what speech-to-text can transcribe. The on-device ASR models cover
  Chinese, English, Cantonese, Japanese and Korean only — other languages need a remote transcription
  service, and spoken output in them is limited by the voice model. See [asr.md](./asr.md).

## Bundled example

To include a language out of the box (for example Mexican Spanish), put `es-MX.json` in
`apps/admin-web/public/locales/` in both the source tree and the exported public tree. It is then copied
into `apps/admin-web/dist/locales/` by the web build, appears in the language menu immediately, and is
selected automatically on systems whose language list matches `es-MX` / `es-*`.
