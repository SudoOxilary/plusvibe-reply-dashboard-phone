// Cloudflare Worker entry. Static files in ./public are served by Workers Assets;
// only /api/* reaches this code (see wrangler.toml).
import { handleApi } from './app.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      // Saved replies live in the REPLIES KV namespace (see wrangler.toml).
      return handleApi(request, env, request.headers.get('CF-Connecting-IP'), env.REPLIES);
    }
    return env.ASSETS.fetch(request);
  },
};
