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

## Optional: Enable Google Maps Routing, Geocoding & Static Maps
1. In Google Cloud Console, enable:
   - **Routes API** (uses `TRAFFIC_UNAWARE` → **10,000 free/month Essentials**)
   - **Maps Static API** (**10,000 free/month Essentials**)
   - **Geocoding API** (**10,000 free/month Essentials**)
2. Create an API key restricted to those 3 APIs, then store it as a **Worker secret** (never committed to git or client JS):
   ```bash
   cd worker
   npx wrangler secret put GOOGLE_MAPS_API_KEY
   ```
3. Set daily quotas/budget alerts in Google Cloud Console. Once the secret is set, the Maps widget automatically switches to **Google Maps** (and you can toggle **Google / OSM** anytime in **Menu → Map Provider**).
