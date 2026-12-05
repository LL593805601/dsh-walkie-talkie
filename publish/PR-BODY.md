# Add dsh-walkie-talkie

- [x] One file: `data/plugins/LL593805601__dsh-walkie-talkie.yml` (rename after replacing the placeholder).
- [x] `package.json` declares `dsh.bundle` (`./cordis.patch.yml`) and `dsh.client` (`platform: web`).
- [x] `category: voice` — it is a push-to-talk dictation input.
- [x] Description states what it does; no superlatives.
- [x] Repo has (or will have) the `dsh-plugin` topic.
- [ ] Repo is at least 1 day old — if not, the gate re-runs by itself later; no need to resubmit.

## What it does

Hold Space in the composer for 0.2 s to start recording; release to stop and transcribe. By default the transcript is sent immediately. The toolbar toggle switches to an Enter-confirm mode where the transcript is inserted into the draft and Enter sends it. A short tap still types a plain space. Requires the official Voice Input bundle and the SenseVoice model; the audio pipeline mirrors `@deepseek-ai/dsh-experimental-client-ui-voice-input` (MIT, credited in LICENSE).
