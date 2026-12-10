// Tests for the editing brief handed to an AI outside Cutlist. Run with `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editingBrief } from './handoff.js';

const video = {
  title: 'What Really Happens When You Press Enter',
  status: 'Editing', publish_date: '2026-12-13', is_short: false, skip_shorts: false,
  resources_path: '/Users/me/YT Projects/video_3',
  tags: [{ name: 'Explainer' }],
  brief: {
    audience: 'People who use ChatGPT and wonder how it works.',
    hook: 'You press Enter. What happens in those two seconds?',
    title_options: 'What Really Happens When You Press Enter\nHow AI Really Works',
    thumbnail: 'Enter key with a glowing trail', cta: '', keywords: 'how llm works', notes: '',
  },
  scope: [{ name: 'Search / evergreen', goal: 'Steady views from search', measure: 'Search views at 30 days', main: true,
    questions: [{ text: 'What phrase will people type?', answer: 'how does ChatGPT work' }, { text: 'Unanswered?', answer: '' }] }],
  styles: [{ id: 2, name: 'Clean Tech Explainer', format: 'video' }],
  checklist: [
    { stage: 'Scripting', text: 'Outline written', done: true },
    { stage: 'Editing', text: 'Rough cut', done: true },
    { stage: 'Editing', text: 'Captions checked', done: false },
  ],
  shorts: [{ title: 'Tokens in 30 seconds', status: 'Idea', publish_date: null }],
};

test('the brief carries what an editor needs, and only the Editing checklist', () => {
  const md = editingBrief(video, { themes: { 2: { colors: { accent: '#7b8fe0' } } }, target: 3 });
  assert.match(md, /^# Editing brief: What Really Happens When You Press Enter/);
  assert.match(md, /## Hook \(the first seconds\)\n\nYou press Enter/);
  assert.match(md, /`\/Users\/me\/YT Projects\/video_3`/);
  assert.match(md, /- \*\*What Really Happens When You Press Enter\*\* \(chosen\)/);
  assert.match(md, /how does ChatGPT work/);
  assert.doesNotMatch(md, /Unanswered\?/, 'questions without an answer are left out');
  assert.match(md, /"accent": "#7b8fe0"/, 'the style theme goes in as JSON');
  assert.match(md, /- \[x\] Rough cut\n- \[ \] Captions checked/);
  assert.doesNotMatch(md, /Outline written/, 'other stages are not the editor’s job');
  assert.match(md, /2 more to cut/);
  assert.doesNotMatch(md, /## Call to action/, 'empty fields leave no empty heading');
});

test('a Short says what it promotes and asks for no Shorts of its own', () => {
  const md = editingBrief({ ...video, is_short: true, parent: { title: 'The full video' }, styles: [] }, { target: 3 });
  assert.match(md, /YouTube Short \(vertical\)/);
  assert.match(md, /\*\*Promotes:\*\* “The full video”/);
  assert.doesNotMatch(md, /## Shorts from this video/);
  assert.match(md, /No style chosen yet/);
});
