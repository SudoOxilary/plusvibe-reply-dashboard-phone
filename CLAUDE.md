# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is
A phone web app for replying to a PlusVibe Unibox (cold-email replies), hosted as a Cloudflare Worker. `README.md` is the user-facing guide. Update it when behaviour changes.

## Commands
There is no build step, test suite or linter.
- Local run: `npx wrangler dev` (secrets go in `.dev.vars`: `PLUSVIBE_API_KEY`, `PLUSVIBE_WORKSPACE_ID`, `APP_PASSWORD`). The `AI` binding calls the real Workers AI even locally.
- Deploy: **pushing to `main` deploys to production automatically** (Cloudflare Git integration). The README's `npx wrangler deploy` is not needed.
- Syntax check: `node --check src/app.js`. The frontend JS is inline, so extract the `<script>` block from `public/index.html` to a temp file and `node --check` that.
- Backend test without deploying: `src/app.js` uses only web-standard APIs, so a Node script can `import { handleApi }` and call it with a `new Request(...)` (header `x-app-password`), a fake `env` (`PLUSVIBE_*`, `APP_PASSWORD`, `AI: { run }`) and a fake KV `{ get(key), put(key, value) }`.

## UI rules
Keep the UI as simple as possible: no extra features, labels or overlays unless asked. Reuse the existing styles instead of adding new ones:
- Inputs and input-like boxes: 16px text, `padding:12px`, `border-radius:10px`, `1px solid var(--line)`.
- All grey text (placeholders, hints, empty states) uses `var(--muted)`, the global `::placeholder` rule, or `.hint` (13px).
- Headers are a fixed 56px (plus the safe area) with everything vertically centered. Don't add per-screen header padding.

## Architecture
- `src/worker.js` sends `/api/*` to `handleApi` in `src/app.js` (`run_worker_first` in `wrangler.toml`). Everything else is a static file from `public/`.
- `public/index.html` is the whole frontend: CSS, markup and vanilla JS in one file, with no framework or bundler. It has four screens (`#login`, `#list`, `#thread`, `#settings`), switched by `show(id)`, with `history.pushState` for the back button.
- **Auth:** each request sends the app password in `x-app-password`. The server compares it in constant time, with a per-isolate lockout after failed attempts. The PlusVibe key never reaches the browser. `JACK_PASSWORD` is a second login: `handleApi` narrows `env` to `JACK_WORKSPACE_ID` and uses the KV key `replies:jack`, so he only sees his workspace and his own settings.
- **Multiple workspaces:** `PLUSVIBE_WORKSPACE_ID` is a comma-separated list of `id` or `id:api_key` entries. `/api/threads` fetches every workspace, merges the threads and tags each with `_ws`. The cursor is JSON holding one cursor per workspace. Per-thread calls pass `?ws=` (built by `wsQ(t)` on the client) to choose the workspace and its key.
- **Server-side storage (KV `REPLIES`):** one key, `replies` (`replies:jack` for Jack), holds a JSON blob `{ calendly, templates, hidden, followups, ai }`. Every change goes through `changeReplies`, which reads, modifies, writes and returns the whole blob. The client's `applyReplies()` replaces `saved` with it and caches it in localStorage. Adding a field means touching four places: the default in `readReplies`, a route in `handleReplies`, the route regex in `handleApi`, and the `saved` default plus `applyReplies` in `index.html`.
- **Clients:** a client is the `[tag]` in the campaign name, matched anywhere in the name and normalised to lowercase without spaces by `normClient`. A subsequence uses its parent campaign's tag. An untagged campaign has client `''`, shown under "Other" (`clientOf`, `threadClient`). Templates, Calendly links and AI instructions are keyed by client, and `''` means "All clients".
- **PlusVibe rate limits drive the client design:** the inbox loads only the last 7 days and refreshes incrementally, with a full reload every 2 hours and an auto-check every 60 s. Threads (`threads:all`) and opened conversations (`convos`) are cached in localStorage, so reopening a conversation is free until it has a new message or its cache is 2 hours old (subsequence sends don't change the thread). The campaign list is cached for 12 hours. Avoid adding PlusVibe calls to hot paths.
- **Conversation view:** the Unibox thread (`/api/thread/:id`) is merged with the lead's campaign emails (`/api/campaign-emails`, filtered to this thread's campaign and its subsequences via `parent_camp_id`, marked `_camp`). Replies are sent as HTML built by `toHtml()`, which turns bare URLs into links and supports `[text](url)`. Unsent drafts are stored in `localStorage['draft:<thread_id>']`.
- **AI drafts:** `POST /api/draft` calls Workers AI (binding `AI`, model `AI_MODEL` in `src/app.js`, free 10k neurons/day). The prompt includes the client's and "All clients" AI instructions and templates. The model writes `{calendly}` and `{first_name}` placeholders, which the client fills with `fillTemplate()`, the same as templates. Drafts are made only when the ✨ Draft button is tapped.
- **Hidden threads and follow-ups:** a hidden entry stores the latest message timestamp, and the thread reappears when a newer message arrives. A follow-up stores a copy of the thread so it can return after it falls outside the 7-day window.
