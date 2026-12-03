<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.
<!-- LOVABLE:END -->

## Project rules
- The Chrome extension lives in `melo-extension/` (plain MV3, no build step) and calls the published app's `/api/melo-stream` and `/api/speak`; keep CORS on those routes. Why: one backend serves both the web app and the extension.
- Serve the sitemap through a TanStack server route using explicit router `staticData.sitemap` decisions. Why: public URLs stay current while private pages and APIs remain excluded.
- Keep Melo barge-in local: use Web Audio RMS levels and Web Speech transcription, aborting stale reply/TTS work without adding raw microphone audio to Melo API requests.
