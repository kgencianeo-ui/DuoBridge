# DuoBridge Translate

## Open the app

Visit [DuoBridge Translate](https://duobridge-translate.onrender.com/). The GitHub Pages URL redirects here.

The app runs on Render's free service, which may sleep after inactivity and take about a minute to wake up. Both people should use the same app URL and create a fresh invite code. Invite codes are temporary and can stop working after a server restart or when everyone leaves the session.

## Optional: deploy on a VPS with Docker

This deployment runs the Node.js app behind Caddy. Caddy provides HTTPS and proxies Socket.IO/WebSocket traffic to the app.

1. Point a domain you control to the VPS's public IP address. Allow inbound TCP ports 80 and 443 (and UDP 443 for HTTP/3) in the VPS firewall.
2. Install Docker Engine and the Docker Compose plugin on the VPS, then clone this repository.
3. Copy `.env.example` to `.env`. Set `GROQ_API_KEY` to your Groq key and `DOMAIN` to your domain. Keep `PORT=3000`.
4. From the project directory, run:

   ```sh
   docker compose up -d --build
   ```

5. Open `https://` followed by your domain.

To update after a GitHub change, run `git pull` and then `docker compose up -d --build`. View app logs with `docker compose logs -f app`.

The `.env` file is excluded from Git and the Docker build context. Do not commit it. This avoids Render's free-tier spin-down, but the VPS and domain must remain active and may have ongoing costs.
