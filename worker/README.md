# Cloud Phone Maps Sync Relay (Cloudflare Worker)

Enables:
1. Expanding shortened **`maps.app.goo.gl/...`** Google Maps links (which browsers cannot follow directly due to CORS).
2. Generating a **4-digit numeric code** valid for 24 hours so you can send a route from a smartphone/PC and open it on your HMD 110 4G in 2 seconds.

## One-time deploy (Free tier: 100k req/day + IPv6)
```bash
cd worker
npx wrangler login
npx wrangler kv namespace create SYNC_KV
# Paste the returned id into worker/wrangler.toml
npx wrangler deploy
```

You will receive a public HTTPS URL like:
`https://cloudphone-maps-sync.<your-subdomain>.workers.dev`

## Connect to the widget
Either:
- Set it in the widget: **Menu → Sync Relay** (saved locally on your device), **or**
- Set GitHub repo secret/variable `VITE_SYNC_API_URL` and rebuild via GitHub Actions.
