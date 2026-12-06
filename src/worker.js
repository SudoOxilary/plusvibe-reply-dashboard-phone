// Cloudflare Worker entry. Static files in ./public are served by Workers Assets;
// only /api/* reaches this code (see wrangler.toml).
import { handleApi } from './app.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      // Saved replies live in the REPLIES KV namespace (see wrangler.toml).
      const store = env.REPLIES && { get: () => env.REPLIES.get('replies'), put: (v) => env.REPLIES.put('replies', v) };
      return handleApi(request, env, request.headers.get('CF-Connecting-IP'), store);
    }
    return env.ASSETS.fetch(request);
  },
};
