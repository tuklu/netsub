# Privacy

NetSub has no servers, no analytics and no tracking. Nothing is sent to the developer.

**What leaves your browser:** the subtitle text of the episode you're watching goes to the
translation service you picked in the popup (Google Translate by default, or Google Cloud, DeepL,
Gemini or OpenAI if you added a key). That service's own privacy policy applies to it.

**What's stored, and where:**

- Language and translator choice: Chrome sync storage, so it follows your Chrome profile.
- API keys: local storage on this device only, never synced.
- Saved translations and today's character count: local storage on this device. "Clear saved
  translations" in the popup deletes the translations.

**What it reads on Netflix:** only the subtitle track list and the subtitle files Netflix's player
already downloads. It doesn't read your account, viewing history or payment details.

Questions: open an issue at https://github.com/tuklu/netsub/issues
