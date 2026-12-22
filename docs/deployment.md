# Running Nyaya for a real office

One server, one office (or a few), HTTPS, a daily checked backup, and a restore that has been tried. Everything is in `deploy/`.

**Fits:** a pilot with one or two private firms. **Does not fit:** criminal justice information. That needs the CJIS profile, a CJIS-compliant host and the assessments in [compliance-implementation-plan.md](compliance-implementation-plan.md).

## What you need

- A Linux server you control, with Docker and the Compose plugin. Start with 2 CPUs, 4 GB of memory and 80 GB of disk; the case files times the number of backups kept decides the disk. Choose the country it sits in with the firm.
- A name such as `nyaya.example.com` whose DNS points at the server, with ports 80 and 443 open. Nothing else needs to be open except your own SSH access.
- Disk encryption turned on at the host. Nyaya encrypts records and files itself; this covers the rest.
- An Anthropic API key **belonging to whoever pays for the pilot**, with a monthly spending limit set in the Anthropic console.

## First time

```
git clone <repository> nyaya && cd nyaya/deploy
sudo ./nyaya.sh init nyaya.example.com
```

Then, in this order:

1. **Copy `deploy/secrets/data_key` to a password manager or safe.** It opens the data and every backup. If it is lost, nobody can recover anything. Do not keep it with the backups.
2. Put the Claude key in `deploy/nyaya.env`. Leave it empty to run without AI.
3. Set `NYAYA_BACKUPS` in `deploy/.env` to a folder on another disk.
4. Create the office. The temporary password is shown once:

   ```
   sudo ./nyaya.sh setup --office "Smith & Lee LLP" --admin jsmith --name "J. Smith" --role Partner
   ```

5. Optional, a few minutes: the full California and federal law library: `sudo ./nyaya.sh law`. Without it Nyaya has the core sections only.
6. `sudo ./nyaya.sh start`. The first build can take a long time on a slow connection.

Open the address and sign in. The administrator chooses a password, sets up two-step sign-in, and adds people under **Office administration**.

An empty server refuses to start. It never creates the demo accounts, whose password is public.

## Backups

- Nyaya makes a full, encrypted backup every 24 hours, opens every record and file in it to check it, and keeps the newest 14 (`NYAYA_BACKUP_HOURS`, `NYAYA_BACKUP_KEEP` in `nyaya.env`).
- Failures appear under **Office administration → Compliance**, and go to `NYAYA_ALERT_WEBHOOK` if set.
- **Copy the backup folder to another place every day** (another provider or an office machine), for example with `restic` or `rclone` from cron. Nyaya does not do this step. A backup on the same server is lost with the server.

| Command | What it does |
|---|---|
| `./nyaya.sh backup` | Backs up now. Stops Nyaya for a moment. |
| `./nyaya.sh check-backup` | Opens every record in the newest backup, changes nothing. Stops Nyaya for a moment. |
| `./nyaya.sh restore <name>` | Replaces the live data. The old data is moved aside, not deleted. |
| `./nyaya.sh status` | Running or not, disk space, newest backup. |
| `./nyaya.sh update` | Backs up, then rebuilds and restarts. Run it after `git pull`. |

## If the server is lost

1. New server, same steps as above, but **skip `setup`** and put the saved key back as `deploy/secrets/data_key` before `init` (init keeps a key that is there).
2. Copy a backup into `<backup folder>/nyaya/`.
3. `sudo ./nyaya.sh restore <name>`, then `sudo ./nyaya.sh start`.
4. Sign in, open a case and one original file, and run **Audit log → Check integrity**.

Practise this before the first real case, and every three months. Tested on 22 December 2026 with Docker on a development machine: the data volume was deleted, and the account, case, passages and original file came back with the audit chain intact. It has **not** been tried on a hosted server or with a public certificate.

## Before the first real case

- [ ] The data key is stored away from the server, and a second person can get to it.
- [ ] Backups are copied to another place, and one restore has been practised.
- [ ] A spending limit is set in the Anthropic console.
- [ ] The firm has signed the pilot terms ([pilot-terms.md](pilot-terms.md), after a lawyer has reviewed them).
- [ ] The firm has decided which cases may be sent to Claude, and **Office rules → outside services** matches.
- [ ] The server's own updates are automatic (for example `unattended-upgrades`).
- [ ] Someone is named in [incident-response-plan.md](incident-response-plan.md).
- [ ] Virus scanning of uploads is set up (`NYAYA_CLAMAV`), or the firm has accepted going without it.
