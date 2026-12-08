# Cutlist

Local app for planning and tracking the channel's video projects, from idea to publish.

- **Dashboard**: totals, the next 14 days against your posting goal, videos that need Shorts, published videos whose numbers were never logged, what's up next, the pipeline by stage, and videos by tag and style.
- **Strategies**: why a video is made and who it's for (Wide reach, Search / evergreen, Niche target, Perspective shift and more). Each video picks a main strategy and an optional second one. Their questions scope the video, and their steps are added to its checklist.
- **Videos**: each video has a title, resources folder (opens in Finder), stage, publish date, strategies, tags and styles. Its page has the **strategy** questions, a **brief** (audience, hook, keywords, title options, thumbnail, call to action, notes) and a **checklist** grouped by stage. A video can't move past Idea until it has a strategy with its questions answered and a brief with an audience and a hook.
- **Calendar**: a month view. Drag videos onto days to schedule them, see overdue and unscheduled videos, and check each week against your posting goal.
- **Shorts linking**: link a Short to the full-length video it promotes, and create Shorts straight from a video's page. Tick **Skip Shorts** on a video's Shorts card when it won't get any: it drops off "videos that need Shorts" and you get no reminders to cut them. The assistant can set it too.
- **Results**: a published video keeps snapshots of its YouTube numbers — views, CTR, average view duration, subscribers gained, comments, likes — at 48 hours and again at 30 days, plus a note for the strategy's own measure. Typing them in ticks the matching checklist item; clearing them unticks it.
- **Analytics**: ranks strategies, styles and tags by the numbers logged for the videos that use them (medians, so one outlier can't carry an average), lists the best and worst videos, and lists the published ones whose numbers were never logged. Filter by checkpoint, by Shorts or long videos, and by how recently they went up.
- **YouTube**: paste a video's YouTube link in Edit (or pick it from your channel's uploads), and connect YouTube once in Settings. Cutlist then pulls each published video's 48-hour and 30-day numbers from YouTube Analytics on its own: views, likes, comments, average view duration, % viewed and subscribers gained, plus the live totals shown under the title. A checkpoint is filled about two days after it ends, once YouTube's numbers are complete; **Pull from YouTube** on the Results card asks right away. Numbers you typed are kept unless you choose to replace them. Impressions and CTR aren't in YouTube's Analytics API, so those are still typed from Studio. A linked video's thumbnail is saved too, from the largest size YouTube has, and checked twice a day in case you change it; it shows on the video rows, the board and the video's Details card. Thumbnails are public, so this works before you connect. Read-only: nothing is ever changed on YouTube.
- **Growth**: everything due today or late, and the next 14 days: posts for each platform, Shorts to cut, videos to publish and numbers to log. Below it, every published video with its latest numbers and plain advice on what holds its reach back (thumbnail, hook, reach, Shorts, promotion, search). A video's page has the same advice plus its **Promotion** plan: posts dated from the publish day that you tick off, skip, link to, or add to.
- **Reminders**: while Cutlist runs it checks every five minutes and, from the hour set in Settings, shows one macOS notification a day for anything due. Set `CUTLIST_NO_REMINDERS=1` to turn the checker off (for a test copy, say).
- **Assistant**: chat with a model from an AI provider and give it work in plain words: add a video, write its brief, answer its strategy questions, log numbers, add posts, or build a style from a reference video you attach (it looks at frames pulled with ffmpeg). It acts through Cutlist's own API, so the usual rules apply, and it has no delete tools. It reads files only inside the folder set in Settings and in what you attach. Chats, uploads and frames live in `data/ai/` and the database.
- **Assistant bubble**: the button in the bottom-right corner of every page opens a small chat. Each message carries a snapshot of the page you are on (its text and the values in its fields), so "this video" or "these numbers" mean what is on screen. When the assistant changes something, the page underneath redraws. The chat carries on as you move between pages; the arrow opens it on the full Assistant page.
- **AI providers** (Settings): any OpenAI-compatible endpoint — Ollama, vLLM or Open WebUI on the DGX Spark, LM Studio, OpenRouter. Name, base URL, model, optional key (kept in the database, never sent to the browser) and whether the model can see images. The model needs tool calling. `ffmpeg` and `ffprobe` (Homebrew) are needed to look at videos.
- **Settings**: AI providers, platforms you post on, reminders, posting goal, tags, strategies, checklist templates (by stage, optionally by tag), and styles. A style is a JSON theme file with a preview video, grouped as Videos or Shorts.

## Measuring what you publish

Strategies say what success looks like ("watch time over 50%", "comments that show real debate") and a checklist reminds you to note views and CTR after 48 hours. The **Results** card on a video's page is where those numbers go, and **Analytics** is where they come back as evidence: which strategy actually pulls views, which style earns the click, which tag is carrying its weight. Only videos with numbers count towards a ranking, and a checkpoint with nothing logged is listed as missing rather than counted as a zero — an empty field is not a bad result. Shorts are never ranked against long videos, because their view counts are not comparable.

## Run

Requires Node 22.13+ (uses the built-in `node:sqlite`; no `npm install` needed).

```bash
npm start
```

Then open http://localhost:4321. The server only listens on this computer (127.0.0.1).

`npm test` runs the checks for the results and analytics maths against a throwaway database; `npm run check` parses every file. Neither needs anything installed.

## Data

Everything lives in `data/`:

- `cutlist.db` (plus `-wal` and `-shm`): SQLite database with videos, tags, briefs, checklists, dates, results and settings
- `styles/*.json`: one theme file per style
- `styles/media/`: style preview videos

Back up the whole `data/` folder, ideally with the app stopped. Set `CUTLIST_DB` to keep the database somewhere else.

## Start at login

`~/Library/LaunchAgents/local.cutlist.plist` starts Cutlist when you log in and restarts it if it crashes, so reminders keep firing. Output goes to `data/cutlist.log`.

```bash
launchctl kickstart -k gui/$(id -u)/local.cutlist    # restart after changing the code
launchctl bootout gui/$(id -u)/local.cutlist         # stop it until next login
rm ~/Library/LaunchAgents/local.cutlist.plist        # then it won't start at login any more
```

## Connecting YouTube

Cutlist reads your analytics through your own Google Cloud project, so no one else's app is in between:

1. In [Google Cloud Console](https://console.cloud.google.com/projectcreate), create a project.
2. Enable the **YouTube Analytics API** and the **YouTube Data API v3**.
3. In **Google Auth Platform**, choose **External**, add your Google account as a test user, then **Publish app** under Audience. While it is in Testing, Google ends the sign-in every 7 days. Google will show an "unverified app" warning when you connect; that is expected for your own project.
4. Under **Clients**, create an OAuth client of type **Desktop app**, and paste its ID and secret into **Settings → YouTube**.
5. Click **Connect YouTube** and allow read-only access. The tokens are kept in `data/cutlist.db`.

The sync runs while the app is running (hourly check, one pull a day). Set `CUTLIST_NO_YOUTUBE_SYNC=1` to turn it off.


## Hosted, for many creators

The same code runs as a web app that creators sign up for. Set `CUTLIST_MODE=hosted` and it changes in these ways:

- **Accounts.** People sign up with an email and password (confirmed by an emailed link, resettable by email) or with Google. Sessions are HttpOnly cookies; passwords are hashed with scrypt; sign-in, sign-up and reset are rate-limited.
- **One workspace per creator, one database per workspace.** Each workspace (a channel) has its own SQLite file and folders under `data/workspaces/<id>/`; every request runs against the signed-in person's file only, so one creator's queries cannot reach another's data. People, sessions and memberships live in `data/accounts.db`. Deleting an account deletes the workspaces only it owns, files and all.
- **Mac-only features are off.** Opening folders in Finder, notifications, and reading files on the server's disk. The assistant reads only files attached in that workspace. The resources folder is kept as a note.
- **Admins and a shared library.** Admins (`CUTLIST_ADMIN_EMAILS`, plus anyone an admin promotes) manage everything at **/admin**: people (add, edit, make admin, delete), styles, tags, strategies, the AI providers and daily limit, and who may sign up. Only admins can change these; the server refuses everyone else. Styles, tags, strategies and providers are shared: they live in `data/library/` and every change is copied into each workspace with the same ids, so videos keep their links. The first time it runs, the library starts as a copy of the first workspace's styles, tags and strategies, plus the model from `.env`.
- **AI providers set by admins**, paid for by you, with a daily message limit per person. Creators can't add their own (a server that fetches any URL it is given can be turned against its own network). Keys stay in the library and never reach a workspace or the browser.
- **YouTube** connects with the app's own Google client (the same one used for Google sign-in).
- Requests from other sites are refused, and the usual security headers are sent.

| Setting | What it is |
|---|---|
| `CUTLIST_MODE=hosted` | Turn on accounts and workspaces |
| `CUTLIST_ADMIN_EMAILS` | These addresses (comma-separated) are always admins. Admins can make others admins in /admin |
| `CUTLIST_ALLOWED_EMAILS` | Only these addresses (comma-separated) can sign up; for a private server. Existing accounts still sign in. Only the starting value: after the first run, admins edit the list in Admin → Sign-up |
| `CUTLIST_PUBLIC_URL` | The address people use, e.g. `https://cutlist.example.com` (links in emails, Google redirects, secure cookies) |
| `CUTLIST_DATA` | Where data lives (default `./data`); put it on a persistent disk and back it up |
| `HOST`, `PORT` | Where to listen (default `0.0.0.0:4321` when hosted); put a proxy that terminates HTTPS in front |
| `CUTLIST_TRUST_PROXY=1` | Read the visitor's address from `X-Forwarded-For` (for rate limits) when behind a proxy |
| `RESEND_API_KEY`, `MAIL_FROM` | Send email through Resend. Without a key, emails are written to `data/outbox.log` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | A Google OAuth client of type **Web application**, with redirect URIs `<public url>/api/auth/google/callback` and `<public url>/api/youtube/callback`. Optional: without it, email sign-in only |
| `CUTLIST_AI_BASE_URL`, `CUTLIST_AI_KEY`, `CUTLIST_AI_MODEL` | The first AI provider (any OpenAI-compatible API); `CUTLIST_AI_VISION=1` if it reads images. Only read when the library is made; after that, admins manage providers in Admin → AI |
| `CUTLIST_AI_DAILY_MESSAGES` | Messages per person per day (default 40), until an admin changes it in Admin → AI |
| `CUTLIST_MAX_UPLOAD_MB` | Largest file a creator can attach (default 500) |

Try it locally:

```bash
CUTLIST_MODE=hosted CUTLIST_DATA=./data-hosted PORT=4400 CUTLIST_PUBLIC_URL=http://localhost:4400 node server.js
```

Before inviting the public: Google must verify the OAuth client (YouTube's analytics scope is "sensitive"), and the app needs a privacy policy and terms that meet the YouTube API Services policies.

## Deploying on the DGX Spark

Cutlist runs on the Spark in hosted mode, in Docker, so it has a login and its own data. Caddy sits in front and serves it over HTTPS on your home network. Nothing is opened to the internet.

**Files:** `Dockerfile` (Node 24 + ffmpeg), `compose.yaml` (the app and Caddy), `deploy/Caddyfile`, `.env.example` (settings), `deploy/backup.sh`. Data lives in `deploy/data/` on the Spark.

### First time

On the Spark (DGX OS comes with Docker):

```bash
git clone https://github.com/lalusaud/cutlist.git && cd cutlist
cp .env.example .env && nano .env
mkdir -p deploy/data
docker compose up -d --build
```

In `.env`:

- `CUTLIST_HOSTNAME` is the Spark's name on your network (`hostname` on the Spark, plus `.local`, e.g. `spark-1a2b.local`), and `CUTLIST_PUBLIC_URL` is `https://` plus that name.
- `CUTLIST_ADMIN_EMAILS` and `CUTLIST_ALLOWED_EMAILS` are your email, so you are the admin and only you can sign up. Add other people later in **/admin**.
- `CUTLIST_AI_*` points at a model on the Spark. Ollama only listens on 127.0.0.1 by default, so Docker can't reach it: run `sudo systemctl edit ollama`, add `Environment="OLLAMA_HOST=0.0.0.0"` under `[Service]`, then `sudo systemctl restart ollama`. Pick a model that supports tool calling.

`deploy/data` must be writable by the container's user (uid 1000). It is if you made it as the Spark's first user; otherwise run `sudo chown 1000:1000 deploy/data`.

Then open `https://<CUTLIST_HOSTNAME>` and sign up. Without `RESEND_API_KEY`, the confirmation link goes to `deploy/data/outbox.log` (`docker compose logs cutlist` shows it too).

### Trust the certificate once per device

Caddy signs the certificate with its own local authority. Copy its root to your Mac and trust it, and the browser stops warning:

```bash
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./caddy-root.crt   # on the Spark
scp <spark>:cutlist/caddy-root.crt . && sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain caddy-root.crt   # on the Mac
```

### Or: Tailscale instead of Caddy

If the Spark is on your tailnet, Tailscale can give it a real certificate and reach it from anywhere you're signed in. Remove `COMPOSE_PROFILES=caddy` from `.env`, set `CUTLIST_PUBLIC_URL=https://<spark>.<tailnet>.ts.net`, then on the Spark:

```bash
sudo tailscale serve --bg 4321
```

### Updating

```bash
git pull && docker compose up -d --build
```

### Backups

`./deploy/backup.sh` writes `deploy/backups/cutlist-<date>.tar.gz` while the app runs (it uses SQLite's backup, so the databases are consistent) and keeps the newest 14. Run it daily with `crontab -e`:

```
0 3 * * * cd /home/<you>/cutlist && ./deploy/backup.sh
```

Copy the backups off the Spark now and then. To restore: `docker compose down`, unpack the archive into `deploy/data/`, then `docker compose up -d`.

### Bringing your Mac's data across

Sign up on the Spark first; your workspace is `deploy/data/workspaces/1/`. Stop Cutlist on the Mac so its database is complete, then:

```bash
scp data/cutlist.db <spark>:cutlist/deploy/data/workspaces/1/cutlist.db   # from the Mac
scp -r data/styles/ <spark>:cutlist/deploy/data/workspaces/1/
```

On the Spark, run `docker compose stop cutlist` before the copy and `docker compose start cutlist` after. Then connect YouTube again in Settings: the hosted app uses its own Google client, not the one on your Mac.

## Addresses

Pages have plain addresses, like `/videos/my-video` or `/videos?status=Published`. Old links with `#/` (bookmarks, saved chats) are rewritten when they open.
