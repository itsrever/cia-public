# Deploying CIA for your team — step by step (first-timer friendly)

> **This is one example deployment**, not the only way to run CIA: a small AWS machine that only VPN users can reach, with the built-in default carrier reading its rate card from a Postgres database in the same network. If you add carriers from the Setup page instead, skip the `RATES_DB_*` settings. If the machine is reachable from anywhere wider than a VPN, set `CIA_BASIC_AUTH` and put HTTPS in front (see the README, "Run it for a team").
>
> The font steps are optional. The interface is designed around the Roobert typeface, which is commercially licensed and not part of this repository. Without the font files it uses the system font; copy them into `public/fonts/` only if you hold a licence.

This walks you through putting the app on a small always-on computer inside your
company's AWS network, so anyone on the VPN can use it. You do this **once**
(~20–30 min). No prior AWS experience assumed.

## The mental model (read this first)

- **The app** is a small web server. Right now it runs on your laptop. We want it
  on a computer that's always on and that your finance team can reach.
- **That computer is an "EC2 instance"** — just a rented Linux machine in AWS.
- It has to live **inside your company's private network** (the "VPC") because
  that's the only place the database is reachable from.
- **The lock on the door is the VPN.** We'll configure the machine so *only*
  people connected to your AWS VPN can open the app. No passwords in the app — if
  you're on the VPN, you're in; if not, you can't even see it.

A few AWS words you'll meet:
- **VPC** = your company's private network in AWS.
- **Subnet** = a section of that network. (A "public" subnet can reach the
  internet; a "private" one needs a "NAT gateway" to reach the internet.)
- **Security group** = a firewall for one machine: a list of who may connect and
  on which port. This is what enforces "VPN only".
- **SSH** = how you log into the Linux machine from your laptop (a terminal).

---

## Step 0 — Find 3 things (write them down)

Open the AWS Console (your **region**, top-right).

1. **Which network the database is in.** Go to **RDS** → click your `analytics`
   database → tab **Connectivity & security**. Note the **VPC** (like `vpc-…`) and
   one **Subnet** (like `subnet-…`).
2. **The database's firewall.** Same page, note the **VPC security group**
   (like `sg-…`). Call this **RDS-SG**.
3. **Who's allowed in (the VPN's address range).** Go to **VPC** → left menu
   **Client VPN endpoints** → your endpoint → field **Client IPv4 CIDR**
   (looks like `10.0.0.0/22`). Call this **VPN-CIDR**. This is the set of
   addresses your VPN hands out — i.e., your team.

You now have: **VPC**, **Subnet**, **RDS-SG**, **VPN-CIDR**.

---

## Step 1 — Create the machine (EC2)

1. Go to **EC2** → **Launch instance**.
2. **Name:** `cia`.
3. **AMI (the OS):** *Amazon Linux 2023*.
4. **Instance type:** `t3.small`.
5. **Key pair:** click *Create new key pair* → name it `cia-key` → download the
   `.pem` file. **Keep it safe** — it's how you log in. (On your laptop run
   `chmod 400 cia-key.pem` so it's private.)
6. **Network settings** → *Edit*:
   - **VPC:** the one from Step 0.
   - **Subnet:** the one from Step 0. *(If you have a choice, pick a subnet that
     can reach the internet — see the NAT note at the bottom. If unsure, also set
     "Auto-assign public IP = Enable"; the firewall below still keeps it private.)*
   - **Firewall (security groups):** *Create security group*, name it `cia-sg`,
     and add **two inbound rules**, both with **Source type = Custom** and
     **Source = your VPN-CIDR** (e.g. `10.0.0.0/22`):
     - Type **SSH** (port 22)
     - Type **Custom TCP**, port **3000**
   - ⚠️ Do **not** use `0.0.0.0/0` (that would mean "the whole internet").
7. **Launch instance.** Click the instance, note its **Private IPv4 address**
   (like `10.0.x.x`) — that's the address your team (and you) will use.

---

## Step 2 — Let the machine talk to the database

The database has its own firewall (RDS-SG) and by default won't accept the new
machine. Fix that:

1. **EC2** → **Security Groups** → open **RDS-SG** → **Edit inbound rules** →
   **Add rule**: Type **Custom TCP**, Port **5432**, **Source = `cia-sg`**
   (start typing "cia-sg" and pick it). **Save.**

This says "the `cia` machine may connect to the database on port 5432."

---

## Step 3 — Log into the machine and install the app

1. **Connect your AWS VPN** (the same client your team uses).
2. In a terminal on your laptop (in the project folder, so `cia-key.pem` is handy):
   ```bash
   ssh -i cia-key.pem ec2-user@<PRIVATE-IP>
   ```
   (Replace `<PRIVATE-IP>` with the address from Step 1. Type `yes` if it asks to
   trust the host.)
3. Now you're "on the machine". Install git, get the code, run the setup script:
   ```bash
   sudo dnf install -y git
   sudo git clone https://github.com/<your-org>/CIA.git /opt/cia
   sudo bash /opt/cia/deploy/setup.sh
   ```
   The setup script creates a user, installs the `bun` runtime, installs the app's
   dependencies, and registers it as a background service. It prints what's left
   to do (the next step).

---

## Step 4 — Add the two secret files

These can't live in GitHub, so you add them on the machine.

**a) The settings file (`.env`)** — paste your real database password where shown:
```bash
sudo tee /opt/cia/.env >/dev/null <<'ENV'
RATES_DB_HOST=<your-db-host>
RATES_DB_PORT=5432
RATES_DB_NAME=your_db
RATES_DB_USER=readonly_user
RATES_DB_PASSWORD=PASTE_YOUR_DB_PASSWORD_HERE
RATES_DB_SSL=require
OVERCHARGE_TOLERANCE_CENTS=50
ANTHROPIC_API_KEY=PASTE_YOUR_KEY_OR_LEAVE_BLANK
PORT=3000
ENV
sudo chmod 600 /opt/cia/.env && sudo chown cia:cia /opt/cia/.env
```

**b) The licensed fonts** (they're not in GitHub). Open a **second terminal on your
laptop** (still on the VPN), in the project folder:
```bash
scp -i cia-key.pem public/fonts/*.otf ec2-user@<PRIVATE-IP>:/tmp/
```
Then back **on the machine**:
```bash
sudo mkdir -p /opt/cia/public/fonts && sudo mv /tmp/*.otf /opt/cia/public/fonts/
sudo chown -R cia:cia /opt/cia/public/fonts
```

---

## Step 5 — Start it and check it works

On the machine:
```bash
sudo systemctl start cia
systemctl status cia                       # should say: active (running)
curl -s localhost:3000/api/health          # should include "revenueSource":"db"
```
If `status` is green and health shows `live-db` / `revenueSource:"db"`, you're done.

---

## Step 6 — Tell your team

Send finance: **"Connect the AWS VPN, then open `http://<PRIVATE-IP>:3000`"**
(use the private IP from Step 1). They'll see the same invoices you upload, and the
list survives restarts.

> Finance installs **nothing** except the AWS VPN client (the app you already use).
> The tool runs in their browser. Your laptop does **not** need to be on — the EC2
> machine runs it 24/7 on its own.

---

## Step 7 (optional) — a friendly name: `cia.internal`

So people type `http://cia.internal:3000` instead of an IP. This name only works
**inside your network** (over the VPN) — it's not a public website.

1. **Create the private domain.** AWS console → **Route 53** → **Hosted zones** →
   **Create hosted zone**:
   - Domain name: `cia.internal`
   - Type: **Private hosted zone**
   - VPC: select your VPC (the one from Step 0). Create.
2. **Point the name at the machine.** Open the new zone → **Create record**:
   - Record name: *(leave blank)*
   - Type: **A**
   - Value: the EC2 **private IP** (from Step 1). Create.
3. **Let VPN laptops resolve it.** VPC console → **Client VPN endpoints** → your
   endpoint → **Modify** → **DNS Servers** → set to your **VPC DNS resolver**,
   which is your VPC's network base address **+2** (e.g. VPC range `10.0.0.0/16`
   → resolver `10.0.0.2`). Save. Everyone **reconnects the VPN once** afterward.
4. Now the URL is **`http://cia.internal:3000`**.

> To drop the `:3000` (just `http://cia.internal`), or to add HTTPS, put the small
> Caddy reverse proxy in front — ask and I'll add a one-page addendum. For an
> internal VPN-only tool, `http://cia.internal:3000` is perfectly fine as-is.

---

## Credentials & secrets — who holds what

- **Finance team: nothing.** No app login, no password. Their only "credential" is
  their **AWS VPN profile** (the file/cert your VPN admin issues). On the VPN = in;
  off the VPN = can't even see it.
- **The app's secrets** (DB password, `ANTHROPIC_API_KEY`) live **only** in
  `/opt/cia/.env` on the box — readable by root only (`chmod 600`) and **never in
  GitHub** (`.env` is gitignored). The app reads them once at startup.
- **The database user is read-only** (`analytics`). The app can *read* the rate
  card / process_info / breakdowns but cannot change anything in the DB — so even
  in a worst case, nothing can be modified or deleted through the app.
- **GitHub (private repo):** cloning the code on the box uses *your* GitHub login,
  once. The optional auto-update uses a **read-only deploy key** (can pull, can't
  push).
- **SSH key (`cia-key.pem`):** the admin key to the machine — keep it private, do
  **not** give it to finance. Only admins use it.
- **AWS console:** only you, with your AWS login, to create the box. Nothing
  AWS-related is stored on the machine.
- **Rotating a secret:** edit `/opt/cia/.env`, then `sudo systemctl restart cia`.
- The DB password contains special characters — the `<<'ENV'` quoting in Step 4
  writes them **literally**, so paste it exactly as-is (no escaping needed).

> Optional hardening (later): keep the DB password in **AWS Secrets Manager** and
> give the box an IAM role to fetch it at boot, instead of a plaintext `.env`. Nice
> for production hygiene; not necessary for an internal VPN-only tool.

## Keeping it updated

**⚠️ Reality check: this box has no `git` installed and no deploy key.** `/opt/cia`
is a plain folder of files, not a git checkout — so `git pull` will fail here
unless you do the one-time git setup described further below.

**Manual (what actually works today):** from your laptop, in the project folder,
with the VPN connected, copy the changed code over SSH and restart:
```bash
tar czf - src public | ssh -i cia-key.pem ec2-user@<PRIVATE-IP> \
  'sudo tar xzf - -C /opt/cia && \
   sudo chown -R cia:cia /opt/cia/src /opt/cia/public && \
   sudo systemctl restart cia'
```
If `package.json` changed too, also run on the machine:
`sudo -iu cia /home/cia/.bun/bin/bun install`. Then check
`curl -s localhost:3000/api/health` still returns `"ok":true`.

**Manual, git-based (needs one-time setup below first):** once git + the deploy
key are in place, updating becomes just:
```bash
sudo -iu cia git -C /opt/cia pull && sudo systemctl restart cia
```

**Automatic (optional, needs the same one-time setup):** see `deploy/auto-update.timer`
— it checks GitHub every 5 minutes and updates itself. It needs `git` installed,
`/opt/cia` turned into an actual git checkout, and a read-only **deploy key** so the
machine can pull without you typing a password.

**0) Install git and turn `/opt/cia` into a git checkout** (safe — `.env`, `data/`,
and `public/fonts/*.otf` are gitignored, so `reset --hard` leaves them untouched):
```bash
sudo dnf install -y git   # Amazon Linux 2023; use "apt-get install -y git" on Ubuntu
cd /opt/cia
sudo -iu cia git init
sudo -iu cia git remote add origin https://github.com/<your-org>/CIA.git
sudo -iu cia git fetch origin main
sudo -iu cia git reset --hard origin/main
```

**1) Generate a deploy key:**
```bash
# on the machine, as the cia user:
sudo -iu cia ssh-keygen -t ed25519 -N "" -f /home/cia/.ssh/id_ed25519
sudo -iu cia cat /home/cia/.ssh/id_ed25519.pub
```
Copy that public key into GitHub → repo **<your-org>/CIA** → **Settings → Deploy keys
→ Add deploy key** (read-only). Then point the repo at SSH and enable the timer:
```bash
sudo -iu cia git -C /opt/cia remote set-url origin git@github.com:<your-org>/CIA.git
sudo cp /opt/cia/deploy/cia-update.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now cia-update.timer
```

---

## If something's off

- **`status` not running / health errors:** `journalctl -u cia -n 50` shows the
  app's logs.
- **`health` shows `revenueSource:"file"` or a DB error:** Step 2 (RDS inbound from
  `cia-sg`) isn't set, or the VPN/network can't reach the DB.
- **`setup.sh` hangs downloading bun:** the machine has no internet route. Your
  subnet needs a **NAT gateway** (ask whoever set up the VPC), *or* relaunch the
  instance in a public subnet with "Auto-assign public IP = Enable". The database
  still works either way; this is only about downloading software during setup.
- **Can't SSH:** make sure you're connected to the VPN, you're using the **private**
  IP, and `cia-sg` allows port 22 from your VPN-CIDR.
