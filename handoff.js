// The handoff for an AI outside Cutlist: everything on a video's page that matters for editing,
// as one Markdown text the user copies and pastes into another tool (a chat, an editor's AI).
// Pure: it takes the video as the API returns it plus the themes of its styles.

const STAGE = 'Editing';

const clean = (s) => String(s ?? '').trim();
const section = (title, body) => (clean(body) ? `## ${title}\n\n${clean(body)}\n` : '');
const bullets = (items) => items.filter(Boolean).map((x) => `- ${x}`).join('\n');

/**
 * @param v       the video, as GET /api/videos/:id returns it
 * @param themes  { [styleId]: theme object } for the video's styles
 * @param target  Shorts wanted per long video (from settings), 0 when not set
 */
export function editingBrief(v, { themes = {}, target = 0 } = {}) {
  const b = v.brief || {};
  const kind = v.is_short ? 'YouTube Short (vertical)' : 'YouTube video';
  const titles = clean(b.title_options).split('\n').map(clean).filter(Boolean);

  const about = bullets([
    `**Title:** ${v.title}`,
    `**Format:** ${kind}`,
    `**Stage:** ${v.status}`,
    v.publish_date ? `**Publishes:** ${v.publish_date}` : '**Publishes:** no date yet',
    v.tags?.length ? `**Tags:** ${v.tags.map((t) => t.name).join(', ')}` : '',
    v.resources_path ? `**Footage and files:** \`${v.resources_path}\`` : '',
    v.youtube_url ? `**On YouTube:** ${v.youtube_url}` : '',
    v.is_short && v.parent ? `**Promotes:** “${v.parent.title}” — this Short should make people want the full video.` : '',
  ]);

  const goals = (v.scope || []).map((s) => [
    `**${s.name}**${s.main ? ' (main)' : ''}: ${s.goal}. Measured by: ${s.measure}.`,
    ...(s.questions || []).filter((q) => clean(q.answer)).map((q) => `  - ${q.text} ${clean(q.answer)}`),
  ].join('\n')).join('\n\n');

  const style = (v.styles || []).map((s) => {
    const theme = themes[s.id];
    const json = theme && Object.keys(theme).length ? `\n\n\`\`\`json\n${JSON.stringify(theme, null, 2)}\n\`\`\`` : '';
    return `**${s.name}** (${s.format === 'short' ? 'Shorts' : 'video'} style). Follow its colours, fonts, layout and timings.${json}`;
  }).join('\n\n');

  // Only this stage's items; later stages are not the editor's job.
  const items = (v.checklist || []).filter((i) => i.stage === STAGE);
  const checklist = items.map((i) => `- [${i.done ? 'x' : ' '}] ${i.text}`).join('\n');

  const shorts = v.is_short || v.skip_shorts ? '' : [
    ...(v.shorts || []).map((s) => `- “${s.title}” (${s.status}${s.publish_date ? `, publishes ${s.publish_date}` : ''})`),
    target > (v.shorts || []).length ? `- ${target - (v.shorts || []).length} more to cut: pick the strongest standalone moments, vertical 9:16, under 60 seconds, each pointing back to this video.` : '',
  ].filter(Boolean).join('\n');

  return [
    `# Editing brief: ${v.title}\n`,
    `Instructions for editing this ${v.is_short ? 'Short' : 'video'}, exported from Cutlist. Treat this as the plan; ask before changing the hook, the title or the call to action.\n`,
    section('The video', about),
    section('Who it’s for', b.audience),
    section('Hook (the first seconds)', b.hook),
    section('Goal', goals),
    section('Title', titles.length ? titles.map((t) => (t === v.title ? `- **${t}** (chosen)` : `- ${t}`)).join('\n') : ''),
    section('Thumbnail or cover frame', b.thumbnail),
    section('Call to action (the ending)', b.cta),
    section('Search keywords', b.keywords),
    section('Style', style || 'No style chosen yet. Keep it clean and consistent.'),
    section('Editing checklist', checklist),
    section('Shorts from this video', shorts),
    section('Notes', b.notes),
    section('When you are done', bullets([
      'Say which checklist items above are now done, so they can be ticked off in Cutlist.',
      'List anything you could not do, or any choice you made that changes the plan.',
    ])),
  ].filter(Boolean).join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
