# Deploying CIA for the team (VPN-gated)

> **This is one example deployment**, not the only way to run CIA: a small AWS machine that only VPN users can reach, with the built-in default carrier reading its rate card from a Postgres database in the same network. If you add carriers from the Setup page instead, skip the `RATES_DB_*` settings. If the machine is reachable from anywhere wider than a VPN, set `CIA_BASIC_AUTH` and put HTTPS in front (see the README, "Run it for a team").
>
> The font steps are optional. The interface is designed around the Roobert typeface, which is commercially licensed and not part of this repository. Without the font files it uses the system font; copy them into `public/fonts/` only if you hold a licence.

The app must reach the private RDS database, and access is controlled by the
**AWS VPN** — no app login. So it runs on one small EC2 box **inside the VPC**,
reachable only from the VPN client network.

```
finance laptop ──(AWS VPN)──▶ EC2 (private subnet, :3000) ──▶ DB read replica :5432
```

## 1. The box
- Launch a small EC2 (t3.small is plenty) in a **private subnet of the same VPC** as the RDS instance. Amazon Linux 2023 or Ubuntu.
- **Security groups:**
  - EC2 inbound: TCP **3000** from the **AWS Client VPN CIDR** only (not 0.0.0.0/0).
  - RDS inbound: TCP **5432** from the EC2's security group (so the app can read the DB).
- No public IP needed — only the VPN reaches it.

## 2. Install + app
```bash
sudo useradd -m -s /bin/bash cia
sudo -iu cia bash -c 'curl -fsSL https://bun.sh/install | bash'   # installs ~/.bun/bin/bun
sudo mkdir -p /opt/cia && sudo chown cia:cia /opt/cia
sudo -iu cia git clone https://github.com/<your-org>/CIA.git /opt/cia
cd /opt/cia && sudo -iu cia /home/cia/.bun/bin/bun install
```

## 3. Secrets + fonts (not in git)
- Create `/opt/cia/.env` (chmod 600) with the same vars you run locally:
  ```
  RATES_DB_HOST=...      RATES_DB_PORT=5432   RATES_DB_NAME=your_db
  RATES_DB_USER=readonly_user  RATES_DB_PASSWORD=...  RATES_DB_SSL=require
  OVERCHARGE_TOLERANCE_CENTS=50
  ANTHROPIC_API_KEY=...            # optional (AI Insights Q&A)
  PORT=3000
  ```
  Revenue is read from the revenue table (`REVENUE_TABLE`) in the DB — no file needed.
- Copy the licensed fonts (gitignored) up to the box:
  ```bash
  scp public/fonts/*.otf cia@<box>:/opt/cia/public/fonts/
  ```

## 4. Run it as a service (auto-restart, starts on boot)
```bash
sudo cp /opt/cia/deploy/cia.service /etc/systemd/system/cia.service
sudo systemctl daemon-reload && sudo systemctl enable --now cia
systemctl status cia
curl -s localhost:3000/api/health    # → live-db, revenueSource:"db"
```

## 5. Finance team access
Connect the AWS VPN, then open **`http://<ec2-private-dns>:3000`**. That's it — the
VPN is the gate. (Optional: front it with Caddy on an internal domain like
`cia.internal` for HTTPS; not required over the VPN.)

## Updating (pushing a code change to the box)

**⚠️ `/opt/cia` is not a git checkout on this box** — `git` isn't even installed
and there's no deploy key, so `git pull` will not work here. The only way a
change reaches the box today is copying files over SSH and restarting the service.

From your laptop, in the project root, **with the VPN connected**:
```bash
tar czf - src public | ssh -i cia-key.pem ec2-user@<PRIVATE-IP> \
  'sudo tar xzf - -C /opt/cia && \
   sudo chown -R cia:cia /opt/cia/src /opt/cia/public && \
   sudo systemctl restart cia'
```
Then verify it took:
```bash
ssh -i cia-key.pem ec2-user@<PRIVATE-IP> 'curl -s localhost:3000/api/health'
```

- **Only changed `src/` or `public/`?** The command above is all you need.
- **Added/changed a dependency** (`package.json`)? Also run, on the box:
  `sudo -iu cia /home/cia/.bun/bin/bun install`.
- **Changed `.env`?** It's gitignored and not part of this copy — edit
  `/opt/cia/.env` directly on the box, then `sudo systemctl restart cia`.

Want `git push` alone to update the box (no manual copy step)? See **"Keeping it
updated"** in `RUNBOOK.md` — it's an optional path that needs a one-time setup
(installing `git` + a read-only deploy key) which **hasn't been done on this box**.

## Persistence
- Uploaded invoices persist to **`data/invoices/<id>.json`** (override the dir with
  `INVOICES_DIR`) and are reloaded on startup — the team sees previously loaded
  invoices after any restart/redeploy. Keep this dir on durable disk on the box.
- Rate card + revenue (the revenue table (`REVENUE_TABLE`)) are read fresh from the DB at
  startup, so those are always current after a restart.
