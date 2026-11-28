# Running the hosted server

`node src/http.js` serves `POST /mcp` (stateless Streamable HTTP) and `GET /health`. There are three ways in:

- **No token: the free tier.** Each user, told apart by IP address, gets a daily allowance, and all free use together has a daily cap. The checks run on `SCANIFY_API_KEY`. Past the allowance, the answer points to `MCP_PAID_URL`.
- **`MCP_PROXY_TOKEN`:** a secret held only by a pay-per-call proxy such as xpay. There's no allowance, since the proxy charged for every call. This check is what stops anyone from skipping the proxy for free.
- **A Scanify key (`sfy_...`):** the checks run on that key and count against its plan.

Free and proxy calls run on the partner key. Each one carries a hash of the end user's address, so Scanify's sightings count people rather than one key.

| Variable | |
| --- | --- |
| `PORT` | Default 3002 |
| `SCANIFY_API_KEY` | The partner key that free and proxy calls run on. Its key id must be listed in `API_PARTNER_KEY_IDS` on the API. Without it, there's no free tier |
| `MCP_PROXY_TOKEN` | A long random secret. Give it only to the proxy, as the Bearer token it forwards |
| `MCP_PAID_URL` | The proxy's address (for example `https://scanify.mcp.xpay.sh/mcp`), shown to users who run out |
| `FREE_LINK_CHECKS_PER_DAY` | Default 50 per user |
| `FREE_PAGE_CHECKS_PER_DAY` | Default 10 per user |
| `FREE_TOTAL_PER_DAY` | Default 10,000 for all free users together. A page check counts as 5 |
| `SCANIFY_API_URL` | Default `https://scanify.to/api/v1` |
