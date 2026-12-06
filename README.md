# Cutlist

Local app for planning and tracking the channel's video projects, from idea to publish.

- **Dashboard**: totals, the next 14 days against your posting goal, videos that need Shorts, published videos whose numbers were never logged, what's up next, the pipeline by stage, and videos by tag and style.
- **Strategies**: why a video is made and who it's for (Wide reach, Search / evergreen, Niche target, Perspective shift and more). Each video picks a main strategy and an optional second one. Their questions scope the video, and their steps are added to its checklist.
- **Videos**: each video has a title, resources folder (opens in Finder), stage, publish date, strategies, tags and styles. Its page has the **strategy** questions, a **brief** (audience, hook, keywords, title options, thumbnail, call to action, notes) and a **checklist** grouped by stage. A video can't move past Idea until it has a strategy with its questions answered and a brief with an audience and a hook.
- **Calendar**: a month view. Drag videos onto days to schedule them, see overdue and unscheduled videos, and check each week against your posting goal.
- **Shorts linking**: link a Short to the full-length video it promotes, and create Shorts straight from a video's page.
- **Results**: a published video keeps snapshots of its YouTube numbers — views, CTR, average view duration, subscribers gained, comments, likes — at 48 hours and again at 30 days, plus a note for the strategy's own measure. Typing them in ticks the matching checklist item; clearing them unticks it.
- **Analytics**: ranks strategies, styles and tags by the numbers logged for the videos that use them (medians, so one outlier can't carry an average), lists the best and worst videos, and lists the published ones whose numbers were never logged. Filter by checkpoint, by Shorts or long videos, and by how recently they went up.
- **Settings**: posting goal, tags, strategies, checklist templates (by stage, optionally by tag), and styles. A style is a JSON theme file with a preview video, grouped as Videos or Shorts.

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
