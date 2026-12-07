# Cutlist

Local app for planning and tracking the channel's video projects, from idea to publish.

- **Dashboard**: totals, the next 14 days against your posting goal, videos that need Shorts, published videos whose numbers were never logged, what's up next, the pipeline by stage, and videos by tag and style.
- **Strategies**: why a video is made and who it's for (Wide reach, Search / evergreen, Niche target, Perspective shift and more). Each video picks a main strategy and an optional second one. Their questions scope the video, and their steps are added to its checklist.
- **Videos**: each video has a title, resources folder (opens in Finder), stage, publish date, strategies, tags and styles. Its page has the **strategy** questions, a **brief** (audience, hook, keywords, title options, thumbnail, call to action, notes) and a **checklist** grouped by stage. A video can't move past Idea until it has a strategy with its questions answered and a brief with an audience and a hook.
- **Calendar**: a month view. Drag videos onto days to schedule them, see overdue and unscheduled videos, and check each week against your posting goal.
- **Shorts linking**: link a Short to the full-length video it promotes, and create Shorts straight from a video's page. Tick **Skip Shorts** on a video's Shorts card when it won't get any: it drops off "videos that need Shorts" and you get no reminders to cut them. The assistant can set it too.
- **Results**: a published video keeps snapshots of its YouTube numbers — views, CTR, average view duration, subscribers gained, comments, likes — at 48 hours and again at 30 days, plus a note for the strategy's own measure. Typing them in ticks the matching checklist item; clearing them unticks it.
- **Analytics**: ranks strategies, styles and tags by the numbers logged for the videos that use them (medians, so one outlier can't carry an average), lists the best and worst videos, and lists the published ones whose numbers were never logged. Filter by checkpoint, by Shorts or long videos, and by how recently they went up.
- **YouTube**: paste a video's YouTube link in Edit (or pick it from your channel's uploads), and connect YouTube once in Settings. Cutlist then pulls each published video's 48-hour and 30-day numbers from YouTube Analytics on its own: views, likes, comments, average view duration, % viewed and subscribers gained, plus the live totals shown under the title. A checkpoint is filled about two days after it ends, once YouTube's numbers are complete; **Pull from YouTube** on the Results card asks right away. Numbers you typed are kept unless you choose to replace them. Impressions and CTR aren't in YouTube's Analytics API, so those are still typed from Studio. Read-only: nothing is ever changed on YouTube.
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

