# NetSub Translate

Manifest V3 extension that adds a machine-translated subtitle track to Netflix's own
**Audio & Subtitles** menu. There is no overlay and no DOM manipulation: the extension feeds
Netflix's Cadmium player a synthetic track entry plus a translated TTML file, and the player
renders it with native styling, positioning, and your Netflix subtitle appearance settings.

## How it works

```
Netflix page (MAIN world)            ISOLATED world             Service worker
main-interceptor.js                  isolated-bridge.js         background.js
-------------------------            -------------------        ---------------------------
JSON.parse / Response.json|text  <-  settings from storage
  add "<Lang> [Translated]" to
  timedtexttracks (one TTML
  profile, URL tagged)
  on /watch: prefetch source
  TTML, extract <p> cues      --->   window.postMessage  --->   runtime Port job:
                                     + playhead heartbeat        cache lookup, playhead-first
  translations accumulate     <---                       <---    batches with context,
                                                                 rate limiting, episode cache
Cadmium XHR for tagged URL:
  reuse prefetched translation,
  hold until done (max 15 s),
  fulfill the original XHR
```

- Cadmium downloads a subtitle file once per session and never re-requests it (verified on live
  Netflix: re-selecting the track via the player API or the menu triggers no new request). So the
  translation starts as soon as the track list arrives on a `/watch` page, and Cadmium's request
  is held until it finishes, up to 15 s. If the limit is hit (slow provider, first watch), the
  untranslated cues keep their source text; a reload serves the complete result from cache.
- Prefetch translates the episode even if you never pick the translated track; with paid
  providers that costs API usage per episode watched. Trailers on browse pages are never prefetched.
- Translations replace only the children of each `<p>`; timing attributes are never touched.
  Line structure is mapped 1:1 per cue, with per-line span styles preserved.
- Completed episodes are cached in `chrome.storage.local` (keyed by source track, content
  fingerprint, target language, provider), so reloads and seeks are instant.
- Any failure serves the original TTML so subtitles never break.

## Providers

Free Google Translate (no key), Google Cloud Translate, DeepL (Free `:fx` / Pro), Gemini, and
OpenAI or any OpenAI-compatible endpoint. API keys are stored in `chrome.storage.local` only.

## Build and install

```bash
bun install
bun run build     # bundles src/ into extension/build/
bun test
```

Then open `chrome://extensions`, enable Developer mode, **Load unpacked**, and pick `extension/`.
Play a title and choose `<Language> [Translated]` in Netflix's subtitle menu. Toggling the
extension or changing the target language applies on the next video load.

## Layout

- `src/main-interceptor.js`: MAIN world hooks and XHR emulation
- `src/isolated-bridge.js`: message relay and playhead updates
- `src/background.js`: settings, translation jobs, cache, popup API
- `src/shared/`: pure modules (manifest injection, TTML rewrite, planner, providers)
- `extension/`: manifest, popup HTML/CSS, icons; `extension/build/` is generated
