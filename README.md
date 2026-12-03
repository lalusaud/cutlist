# Cutlist

Local app for planning and tracking the channel's video projects, from idea to publish.

- **Dashboard**: totals, the next 14 days against your posting goal, videos that need Shorts, what's up next, the pipeline by stage, and videos by tag and style.
- **Strategies**: why a video is made and who it's for (Wide reach, Search / evergreen, Niche target, Perspective shift and more). Each video picks a main strategy and an optional second one. Their questions scope the video, and their steps are added to its checklist.
- **Videos**: each video has a title, resources folder (opens in Finder), stage, publish date, strategies, tags and styles. Its page has the **strategy** questions, a **brief** (audience, hook, keywords, title options, thumbnail, call to action, notes) and a **checklist** grouped by stage. A video can't move past Idea until it has a strategy with its questions answered and a brief with an audience and a hook.
- **Calendar**: a month view. Drag videos onto days to schedule them, see overdue and unscheduled videos, and check each week against your posting goal.
- **Shorts linking**: link a Short to the full-length video it promotes, and create Shorts straight from a video's page.
- **Settings**: posting goal, tags, strategies, checklist templates (by stage, optionally by tag), and styles. A style is a JSON theme file with a preview video, grouped as Videos or Shorts.

## Run

Requires Node 22.13+ (uses the built-in `node:sqlite`; no `npm install` needed).

```bash
npm start
```

Then open http://localhost:4321. The server only listens on this computer (127.0.0.1).

## Data

Everything lives in `data/`:

- `cutlist.db` (plus `-wal` and `-shm`): SQLite database with videos, tags, briefs, checklists, dates and settings
- `styles/*.json`: one theme file per style
- `styles/media/`: style preview videos

Back up the whole `data/` folder, ideally with the app stopped. Set `CUTLIST_DB` to keep the database somewhere else.
