# Unibox on your phone

A very simple phone web app for replying to your PlusVibe Unibox. Replies go out as HTML, so links work (including a one-tap **+ Calendly** button).

## What you need
- A PlusVibe **Business** plan (that's where you get an API key)
- Your API key and workspace ID: PlusVibe → Settings → API

### More than one workspace
Put all the workspace IDs in `PLUSVIBE_WORKSPACE_ID`, separated by commas: `id1,id2,id3`. The app loads every workspace into one inbox, and replies are sent from the workspace the conversation is in. If a workspace needs its own API key, write it as `id2:its_api_key`. Workspaces without their own key use `PLUSVIBE_API_KEY`.

### Jack's login
Jack opens the same URL and logs in with `JACK_PASSWORD`. He only sees his own workspace (`JACK_WORKSPACE_ID` in `wrangler.toml`, which must also be in `PLUSVIBE_WORKSPACE_ID`), with his own templates, links, AI instructions, hidden conversations and follow-ups.

## Host it on Cloudflare (free)
One-time setup, about 5 minutes:
```bash
npm install
npx wrangler login                              # opens the browser to sign in to Cloudflare
npx wrangler secret put PLUSVIBE_API_KEY        # paste each value when asked
npx wrangler secret put PLUSVIBE_WORKSPACE_ID
npx wrangler secret put APP_PASSWORD            # any password you choose
npx wrangler kv namespace create REPLIES        # storage for templates + links; paste the id it prints into wrangler.toml
npx wrangler deploy
```
You get a URL like `https://unibox-reply.<your-subdomain>.workers.dev`. Open it on your phone, enter your `APP_PASSWORD`, then add it to your home screen: Share → **Add to Home Screen** on iPhone, or ⋮ → **Add to Home screen** on Android.

After you change the code, run `npx wrangler deploy` again. Your secrets stay set.

To test the Cloudflare version locally, put the three values in a `.dev.vars` file (one `NAME=value` per line) and run `npx wrangler dev`.

## Using it
- **Needs reply** lists conversations where the lead wrote last. **Unread** and **All** are the other tabs.
- Under the tabs, **All clients** is the master inbox (every client together). Tap a client chip to see only that client's conversations. Each chip shows how many it has, and the app remembers your choice. Conversations from campaigns without a `[tag]` are under **Other**. The inbox only loads conversations from the last 7 days, to stay under PlusVibe's rate limit. To use even fewer API calls, the phone keeps a copy of the inbox and of the conversations you opened: a refresh only fetches what's new (a full reload happens every 2 hours). New messages are checked for automatically every minute while the app is open, and as soon as you switch back to it. Replies you send in PlusVibe itself also show up then, and the conversation leaves **Needs reply**. Reopening a conversation is free until a new message arrives in it.
- Tap a conversation, type your reply, and tap **Send**.
- Links: any `https://...` you type becomes clickable. `[Book a call](https://calendly.com/you)` turns into a link that shows only the words "Book a call".
- **+ Calendly**: set a link in Settings (and optional link text). Any link works, not only Calendly. Set a default under "All clients", and a different one per client if you like. After that it's one tap, and it picks the conversation's client link.
- Each conversation shows its campaign name and the campaign emails you sent the lead, including label-triggered subsequence follow-ups (dashed bubbles, with the step number), so you can see what they're replying to.
- **Templates and links are synced**: they're saved on the server (Cloudflare KV), so the phone and PC show the same ones.
- **Templates**: save replies per client in Settings. The client is the `[tag]` in the campaign name, e.g. `[scalingcontractors] Roofers US` belongs to `scalingcontractors`. In a conversation, **Templates** shows that client's templates plus any saved for "All clients". `{first_name}` (the lead), `{sender_first_name}` (the mailbox you send from) and `{calendly}` are filled in when you insert one.
- Unsent drafts are saved on the phone.
- **✨ Draft**: in a conversation, tap it to have AI write a reply (Cloudflare Workers AI, Qwen3.8 27B). Always read it before you send. Free up to 10,000 "neurons" a day (about 70–100 drafts), reset at 00:00 UTC. In Settings → **AI drafts**, tap the instructions to open them full screen and write them for all clients and per client (what you offer, prices, what to push for, how to sign off). The ⚙ next to ✨ Draft opens the instructions for the current conversation's client. They save with Save or when you go back. The AI also gets that client's templates as examples. Booking links come out as `{calendly}` and are filled in with the client's link.

## Security
- Your PlusVibe API key stays on the server and never goes to the phone.
- The app is protected by `APP_PASSWORD`. After 5 wrong guesses, that device is locked out for 5 minutes. On Cloudflare this lockout is only partial, so pick a long password.
