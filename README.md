# NetSub

Some shows I wanted to watch had no subtitles in a language I read. So this adds a
"<Language> [Translated]" track to Netflix's own subtitle menu. Netflix's player renders it like
any other track: same styling, same settings, nothing drawn on top of the video.

## Use it

```sh
bun run build
```

Then `chrome://extensions`, turn on Developer mode, Load unpacked, pick the `extension/` folder.
Start an episode and choose "English [Translated]" (or whatever language you set) from the
subtitle menu.

- Translation starts when the episode loads, so it's usually done by the time you pick the track.
- Finished episodes are saved locally. Rewatching costs nothing.
- If Netflix already has your language (CC counts), it does nothing.
- If anything fails, you get the original subtitles.

## Translators

Google Translate (free) works without a key. It's an unofficial endpoint, so the extension caps
it at 500,000 characters a day and backs off for 10 minutes if Google starts refusing requests.

If you need more, bring your own key: Google Cloud Translation, DeepL, Gemini or OpenAI. Keys stay
in your browser's local storage. A custom OpenAI-compatible endpoint works if it allows
cross-origin requests.

## Hacking

```sh
bun install         # test dependency only
bun run build:dev   # adds a "Debug logs" checkbox to the popup, logs go to the console
bun run lab         # every popup state side by side at http://localhost:5178
bun run package     # Web Store zip and signed .crx in dist/
bun test
```

## Contributing

Open an issue first: what's broken, or what you want and why. We talk it through, then you send
the PR. Keep it small and about one thing. PRs that show up without an issue, or that read like
nobody tested them, get closed.

## License

GPL-3.0-or-later. Free software, and it stays that way: forks and modified versions have to be
GPL too. See [LICENSE](LICENSE).

Privacy: no servers, no tracking. Details in [PRIVACY.md](PRIVACY.md).
