import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  STATELESS_LAST_ASSISTANT_MAX_CHARS,
  STATELESS_RECENT_NOTE_TITLES,
  STATELESS_SUMMARY_NOTES,
  STATELESS_USER_REQUEST_MAX_CHARS,
  SUMMARY_MODE_MARKER,
  buildInitPrompt,
  buildStatelessObservationRequest,
  buildStatelessSummaryRequest,
  buildStatelessSystemPrompt,
  clampStatelessText,
  renderObservationPrompt,
  buildObservationPromptParts,
} from '../../src/sdk/prompts.js';
import type { ModeConfig } from '../../src/services/domain/types.js';

const MODE = JSON.parse(readFileSync(join(import.meta.dir, '../../plugin/modes/code.json'), 'utf8')) as ModeConfig;
const BATCH = renderObservationPrompt(buildObservationPromptParts({
  id: 1, tool_name: 'Read', tool_input: '{"file_path":"a.ts"}', tool_output: '"contents"', created_at_epoch: 1_700_000_000_000,
}));

afterEach(() => setSystemTime());

describe('clampStatelessText', () => {
  const max = 10;
  it('leaves text of max - 1 and exactly max characters unchanged', () => {
    expect(clampStatelessText('a'.repeat(max - 1), max)).toBe('a'.repeat(max - 1));
    expect(clampStatelessText('a'.repeat(max), max)).toBe('a'.repeat(max));
  });

  it('keeps exactly max characters and names the one cut character at max + 1', () => {
    expect(clampStatelessText('a'.repeat(max + 1), max)).toBe(`${'a'.repeat(max)}\n[clamped: 1 more chars]`);
  });

  it('does not split a surrogate pair at the cut, and counts what it dropped', () => {
    const text = `${'a'.repeat(max - 1)}😀tail`;
    const clamped = clampStatelessText(text, max);
    expect(clamped).toBe(`${'a'.repeat(max - 1)}\n[clamped: ${text.length - (max - 1)} more chars]`);
    expect(clamped).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });
});

describe('buildStatelessSystemPrompt', () => {
  it('is identical across projects, user requests, titles and clocks, and carries the mode instructions', () => {
    const systems = new Set<string>();
    for (const [project, userPrompt, titles, now] of [
      ['project-a', 'fix login redirect zq', ['zq-note-one'], '2026-01-01T00:00:00Z'],
      ['project-b', 'write docs zq', ['zq-note-two', 'zq-note-three'], '2027-06-30T12:00:00Z'],
    ] as const) {
      setSystemTime(new Date(now));
      systems.add(buildStatelessObservationRequest({ mode: MODE, userPrompt, recentNoteTitles: [...titles], batch: `${project} batch` }).system);
    }
    setSystemTime();
    expect(systems.size).toBe(1);
    const system = [...systems][0];
    expect(system).toBe(buildStatelessSystemPrompt(MODE));
    // The mode's instructions are the opening of every init prompt, too.
    const instructions = buildInitPrompt('p', 's', 'u', MODE, '').split('\n\n<observed_from_primary_session>')[0].trimEnd();
    expect(system.startsWith(instructions)).toBe(true);
    for (const perSession of ['project-a', 'project-b', 'zq', '2026-01', '2027-06']) expect(system).not.toContain(perSession);
  });
});

describe('buildStatelessObservationRequest', () => {
  it('carries the clamped request, titles in order and the batch verbatim, without prior context or a date', () => {
    const request = buildStatelessObservationRequest({
      mode: MODE, userPrompt: 'fix the login redirect', recentNoteTitles: ['first note', 'second note'], batch: BATCH,
    });
    expect(request.user).toContain('<user_request>fix the login redirect</user_request>');
    expect(request.user.indexOf('- first note')).toBeLessThan(request.user.indexOf('- second note'));
    expect(request.user).toContain(BATCH);
    expect(request.user.endsWith(BATCH)).toBe(true);
    expect(request.user).not.toContain('<session_start_context>');
    expect(request.user).not.toContain('<requested_at>');
  });

  it('clamps a long user request at its limit', () => {
    const request = buildStatelessObservationRequest({
      mode: MODE, userPrompt: 'q'.repeat(STATELESS_USER_REQUEST_MAX_CHARS + 5), recentNoteTitles: [], batch: BATCH,
    });
    expect(request.user).toContain(`${'q'.repeat(STATELESS_USER_REQUEST_MAX_CHARS)}\n[clamped: 5 more chars]</user_request>`);
  });

  for (const given of [STATELESS_RECENT_NOTE_TITLES - 1, STATELESS_RECENT_NOTE_TITLES, STATELESS_RECENT_NOTE_TITLES + 1]) {
    it(`keeps the newest ${STATELESS_RECENT_NOTE_TITLES} of ${given} titles`, () => {
      const titles = Array.from({ length: given }, (_, i) => `title-${i}`);
      const { user } = buildStatelessObservationRequest({ mode: MODE, userPrompt: 'u', recentNoteTitles: titles, batch: BATCH });
      const kept = titles.slice(-STATELESS_RECENT_NOTE_TITLES);
      expect([...user.matchAll(/^- (title-\d+)$/gm)].map(match => match[1])).toEqual(kept);
    });
  }

  it('omits the recorded-notes block without titles and puts a multi-line title on one line', () => {
    const none = buildStatelessObservationRequest({ mode: MODE, userPrompt: 'u', recentNoteTitles: [], batch: BATCH });
    expect(none.user).not.toContain('<recorded_notes>');
    const multi = buildStatelessObservationRequest({ mode: MODE, userPrompt: 'u', recentNoteTitles: ['a\n  b\tc'], batch: BATCH });
    expect(multi.user).toContain('- a b c\n</recorded_notes>');
  });

  it('accepts an empty user request', () => {
    const request = buildStatelessObservationRequest({ mode: MODE, userPrompt: '', recentNoteTitles: [], batch: BATCH });
    expect(request.user).toContain('<user_request></user_request>');
  });
});

describe('buildStatelessSummaryRequest', () => {
  const notes = (count: number) => Array.from({ length: count }, (_, i) => ({ title: `note-${i}`, subtitle: i % 2 ? `sub-${i}` : null }));
  const build = (count: number, lastAssistantMessage = 'done') =>
    buildStatelessSummaryRequest({ mode: MODE, userPrompt: 'u', notes: notes(count), lastAssistantMessage });

  for (const given of [STATELESS_SUMMARY_NOTES - 1, STATELESS_SUMMARY_NOTES, STATELESS_SUMMARY_NOTES + 1]) {
    it(`keeps the newest ${STATELESS_SUMMARY_NOTES} of ${given} notes`, () => {
      const kept = [...build(given).user.matchAll(/^- (note-\d+)/gm)].map(match => match[1]);
      expect(kept).toEqual(notes(given).slice(-STATELESS_SUMMARY_NOTES).map(note => note.title));
    });
  }

  it('renders a subtitle when present, and is a summary request with no batch text', () => {
    const { user, system } = build(2);
    expect(user).toContain('- note-1 - sub-1');
    expect(user).toContain('- note-0\n');
    expect(user).toContain(SUMMARY_MODE_MARKER);
    expect(user).not.toContain('<what_happened>');
    expect(system).toBe(buildStatelessSystemPrompt(MODE));
  });

  it('omits the notes block when there are none', () => {
    expect(build(0).user).not.toContain('<session_notes>');
  });

  for (const [length, clamped] of [[STATELESS_LAST_ASSISTANT_MAX_CHARS - 1, false], [STATELESS_LAST_ASSISTANT_MAX_CHARS, false], [STATELESS_LAST_ASSISTANT_MAX_CHARS + 1, true]] as const) {
    it(`${clamped ? 'clamps' : 'keeps'} a last assistant message of ${length} characters`, () => {
      const { user } = build(1, 'm'.repeat(length));
      expect(user.includes('[clamped: 1 more chars]')).toBe(clamped);
      expect(user).toContain('m'.repeat(Math.min(length, STATELESS_LAST_ASSISTANT_MAX_CHARS)));
      expect(user).not.toContain('m'.repeat(STATELESS_LAST_ASSISTANT_MAX_CHARS + 1));
    });
  }
});
