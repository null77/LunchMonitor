# Running LunchMonitor on a server

A push to `master` that passes CI is published as `ghcr.io/null77/lunchmonitor:latest`. Every two minutes the server looks
for a newer build, starts it and waits for its health check. If it does not start, the server goes back to the previous one
and tries that build again a day later. The server fetches builds itself, so GitHub holds no key to it.

## Set up

You need Docker, a Docker network called `edge` shared with an HTTPS proxy such as Caddy, and a DNS name.

1. Merge to `master` once so a build exists, and make the package public in its GitHub settings.
2. Copy this folder to the server and run `sudo bash setup_server.sh lunch.example.com DEPLOY_USER`.
3. Once the first build is up (`journalctl -u lunchmonitor-update`), run as DEPLOY_USER:
   `lunchmonitor --set-password`, then `lunchmonitor --set-token`. Neither shows what you type.
4. Add the site to the proxy (`Caddyfile.site`). It must set `X-Forwarded-For` itself, as Caddy does: the limit on wrong
   passwords relies on it.

Changes to the files in this folder are not deployed: run `setup_server.sh` again. That is deliberate, so a pushed build
cannot loosen its own container.

## What protects it

- **Sign-in:** one password (Argon2id), random session tokens stored only as hashes, `__Host-` cookies that last 14 days. Five
  wrong tries block an address for 15 minutes. Setting a new password signs everyone out.
- **The Lunch Money token** stays in the data folder. The page cannot read it, replace it or change where it is sent.
- **Requests:** changes need this site's own `Origin`; the page allows no inline or third-party scripts; a stranger can send
  at most 4 KB, and only a few at a time.
- **The container** runs as an account that does not exist on the host, with a read-only disk, no capabilities and limits on
  memory, CPU and processes. It publishes no port.

What remains: whoever can push to `master` runs code next to the token, so protect that GitHub account with two-factor
sign-in. Other containers on the `edge` network can reach the app without the proxy, though not past the password.

## Looking after it

- `journalctl -u lunchmonitor-update` shows deploys; `docker logs lunchmonitor-app-1` shows the app.
- Settings, history and secrets are in `/opt/lunchmonitor/data`.
- If budgets could not be checked for a day, the app sends a push saying so. If the server itself is down, nothing does.
