import { describe, expect, it, spyOn } from 'bun:test';

import { REDACTION_MARKER_HINT } from '../../src/utils/redaction.js';
import {
  buildObservationPrompt,
  buildSummaryPrompt,
  decodeObservationField,
  renderObservationBatch,
  renderObservationField,
  renderObservationPrompt,
  buildObservationPromptParts,
  stripImagePayloadsFromField,
} from '../../src/sdk/prompts.js';

const summaryMode = {
  prompts: {
    header_summary_checkpoint: 'summary checkpoint',
    summary_instruction: 'summarize the session',
    summary_context_label: 'last assistant message',
    summary_format_instruction: 'return summary XML',
    xml_summary_request_placeholder: 'request',
    xml_summary_investigated_placeholder: 'investigated',
    xml_summary_learned_placeholder: 'learned',
    xml_summary_completed_placeholder: 'completed',
    xml_summary_next_steps_placeholder: 'next steps',
    xml_summary_notes_placeholder: 'notes',
    summary_footer: 'summary footer',
  },
} as any;

describe('buildObservationPrompt', () => {
  it('instructs the observer to avoid prose skip responses', () => {
    const prompt = buildObservationPrompt({
      id: 1,
      tool_name: 'exec_command',
      tool_input: JSON.stringify({ cmd: 'pwd' }),
      tool_output: JSON.stringify({ output: '/repo' }),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    expect(prompt).toContain('Return either one or more <observation>...</observation> blocks, or <skip_summary reason="noise" />');
    expect(prompt).toContain('Concrete debugging findings from logs, queue state, database rows, session routing, or code-path inspection');
    expect(prompt).toContain('Never reply with an empty response, or with prose such as "Skipping", "No substantive tool executions"');
    // The sentinel is the only no-op answer; anything else is re-asked once, then dropped.
    expect(prompt).toContain('Only <observation> blocks or the <skip_summary /> sentinel complete this tool use');
  });

  it('explains redaction markers only when the observed tool use carries one', () => {
    const base = {
      id: 1,
      tool_name: 'Bash',
      tool_output: JSON.stringify({ output: 'ok' }),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    };
    const plain = buildObservationPrompt({ ...base, tool_input: JSON.stringify({ command: 'ls' }) });
    const redacted = buildObservationPrompt({
      ...base,
      tool_input: JSON.stringify({ command: "curl -H 'Authorization: Bearer <redacted type='openai_key'/>'" }),
    });
    expect(plain).not.toContain('<redacted type=\'...\'/>');
    expect(redacted).toContain(`If you see a "<redacted type='...'/>" marker`);
  });

  it('explains redacted markers in summary prompts', () => {
    const prompt = buildSummaryPrompt({
      id: 1,
      memory_session_id: 'memory-session-1',
      project: '/repo',
      user_prompt: 'summarize',
      last_assistant_message: "Used <redacted type='openai_key'/> during setup.",
    }, summaryMode);

    expect(prompt).toContain("Used <redacted type='openai_key'/> during setup.");
    expect(prompt).toContain(`If you see a "<redacted type='...'/>" marker`);
    expect(prompt).toContain('do not infer the literal value or copy the marker itself into generated memory content.');
  });

  it('offers the skip sentinel, not silence, when there is nothing to summarize', () => {
    const prompt = buildSummaryPrompt({
      id: 1,
      memory_session_id: 'memory-session-1',
      project: '/repo',
      user_prompt: 'summarize',
      last_assistant_message: 'Nothing happened.',
    }, summaryMode);

    expect(prompt).toContain('reply with exactly <skip_summary reason="nothing durable" /> instead of an empty response or prose');
  });
});

describe('buildObservationPrompt oversized field truncation (#2468)', () => {
  it('truncates an oversized outcome field with an elided marker, keeping head and tail', () => {
    const huge = 'HEAD_SENTINEL' + 'A'.repeat(60_000) + 'TAIL_SENTINEL';
    const prompt = buildObservationPrompt({
      id: 1,
      tool_name: 'Read',
      tool_input: JSON.stringify({ file: 'big.txt' }),
      tool_output: JSON.stringify({ content: huge }),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    expect(prompt).toContain('<elided');
    expect(prompt).toContain('reason="oversize"');
    // head and tail of the raw value are preserved
    expect(prompt).toContain('HEAD_SENTINEL');
    expect(prompt).toContain('TAIL_SENTINEL');
    // the oversized field is actually shrunk well below its raw 60k size
    expect(prompt.length).toBeLessThan(40_000);
  });

  it('leaves a small field untouched (no elided marker)', () => {
    const prompt = buildObservationPrompt({
      id: 2,
      tool_name: 'exec_command',
      tool_input: JSON.stringify({ cmd: 'pwd' }),
      tool_output: JSON.stringify({ output: '/repo' }),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    // The prompt always carries a static "<elided chars=... />" instruction line,
    // so assert on the actual truncation marker (reason="oversize") instead.
    expect(prompt).not.toContain('reason="oversize"');
  });
});

describe('buildObservationPrompt image-payload stripping (#3730)', () => {
  const BASE64 = 'iVBORw0KGgoAAAANSUhEUg' + 'A'.repeat(200_000);

  function screenshotOutcome() {
    return JSON.stringify({
      content: [
        { type: 'text', text: 'Took a screenshot of the viewport at 1280x720.' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: BASE64 } },
      ],
    });
  }

  it('keeps no base64 run from an Anthropic image content block', () => {
    const prompt = buildObservationPrompt({
      id: 1,
      tool_name: 'mcp__claude-in-chrome__computer',
      tool_input: JSON.stringify({ action: 'screenshot' }),
      tool_output: screenshotOutcome(),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    // Truncation alone did NOT solve this: it keeps the head and tail of an
    // oversized field, so a screenshot used to survive as thousands of
    // characters of base64 rather than as the caption beside it.
    expect(/A{200,}/.test(prompt)).toBe(false);
    expect(prompt).not.toContain('iVBORw0KGgo');
  });

  it('keeps the text that sits beside the image', () => {
    const prompt = buildObservationPrompt({
      id: 2,
      tool_name: 'mcp__claude-in-chrome__computer',
      tool_input: JSON.stringify({ action: 'screenshot' }),
      tool_output: screenshotOutcome(),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    // Stripping must not degrade into skipping: the caption is the part the
    // observer can actually narrate.
    expect(prompt).toContain('Took a screenshot of the viewport');
  });

  it('says what was removed instead of removing it silently', () => {
    const prompt = buildObservationPrompt({
      id: 3,
      tool_name: 'mcp__claude-in-chrome__computer',
      tool_input: JSON.stringify({ action: 'screenshot' }),
      tool_output: screenshotOutcome(),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    expect(prompt).toContain('image data withheld from the observer');
    expect(prompt).toContain('image/png');
  });

  it('collapses the prompt far below the per-field truncation cap', () => {
    const prompt = buildObservationPrompt({
      id: 4,
      tool_name: 'mcp__claude-in-chrome__browser_batch',
      tool_input: JSON.stringify({ action: 'screenshot' }),
      tool_output: screenshotOutcome(),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    // The prompt is appended to session.conversationHistory and re-sent by
    // every later observation in the session, so this saving compounds.
    expect(prompt.length).toBeLessThan(2_000);
  });

  it('strips images nested inside arrays and objects', () => {
    const prompt = buildObservationPrompt({
      id: 5,
      tool_name: 'mcp__browser__batch',
      tool_input: JSON.stringify({ steps: [{ shot: { type: 'image', source: { data: BASE64 } } }] }),
      tool_output: JSON.stringify({
        results: { pages: [{ blocks: [{ type: 'image', source: { data: BASE64 } }] }] },
      }),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    expect(/A{200,}/.test(prompt)).toBe(false);
  });

  it('strips an OpenAI-style inlined data: URL', () => {
    const prompt = buildObservationPrompt({
      id: 6,
      tool_name: 'some_openai_tool',
      tool_input: JSON.stringify({}),
      tool_output: JSON.stringify({
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + BASE64 } }],
      }),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    expect(/A{200,}/.test(prompt)).toBe(false);
    expect(prompt).toContain('image data withheld from the observer');
  });

  it('leaves a plain http image URL alone — it is short and it carries signal', () => {
    const prompt = buildObservationPrompt({
      id: 7,
      tool_name: 'some_openai_tool',
      tool_input: JSON.stringify({}),
      tool_output: JSON.stringify({
        content: [{ type: 'image_url', image_url: { url: 'https://example.com/shot.png' } }],
      }),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    expect(prompt).toContain('https://example.com/shot.png');
  });

  it('does not touch ordinary tool output', () => {
    const prompt = buildObservationPrompt({
      id: 8,
      tool_name: 'exec_command',
      tool_input: JSON.stringify({ cmd: 'pwd' }),
      tool_output: JSON.stringify({ output: '/repo', type: 'image_of_the_day' }),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    expect(prompt).toContain('/repo');
    expect(prompt).toContain('image_of_the_day');
    expect(prompt).not.toContain('withheld');
  });
});

describe('buildObservationPrompt keeps url-backed image sources (#3730 review)', () => {
  it('leaves an Anthropic url source alone, the same as the OpenAI branch does', () => {
    const prompt = buildObservationPrompt({
      id: 9,
      tool_name: 'mcp__browser__shot',
      tool_input: JSON.stringify({}),
      tool_output: JSON.stringify({
        content: [
          { type: 'image', source: { type: 'url', url: 'https://example.com/shot.png' } },
        ],
      }),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    expect(prompt).toContain('https://example.com/shot.png');
    expect(prompt).not.toContain('withheld');
  });

  it('still elides an Anthropic source whose url is an inlined data: URL', () => {
    const prompt = buildObservationPrompt({
      id: 10,
      tool_name: 'mcp__browser__shot',
      tool_input: JSON.stringify({}),
      tool_output: JSON.stringify({
        content: [
          { type: 'image', source: { type: 'url', url: 'data:image/png;base64,' + 'A'.repeat(100_000) } },
        ],
      }),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    expect(/A{200,}/.test(prompt)).toBe(false);
    expect(prompt).toContain('image data withheld from the observer');
  });

  it('elides an uppercase DATA: URI the same as lowercase data:', () => {
    const prompt = buildObservationPrompt({
      id: 11,
      tool_name: 'mcp__browser__shot',
      tool_input: JSON.stringify({}),
      tool_output: JSON.stringify({
        content: [
          { type: 'image', source: { type: 'url', url: 'DATA:image/png;base64,' + 'A'.repeat(100_000) } },
        ],
      }),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    expect(/A{200,}/.test(prompt)).toBe(false);
    expect(prompt).toContain('image data withheld from the observer');
  });
});

describe('buildObservationPrompt strips the MCP image block shape', () => {
  // An MCP tool result carries the bytes on the block itself:
  // { type: 'image', data: '<base64>', mimeType } — no `source`, no `file`.
  const BASE64 = '/9j/4AAQSkZJRgABAQAAAQ' + 'A'.repeat(200_000);

  function mcpScreenshotOutcome() {
    return JSON.stringify({
      content: [
        { type: 'text', text: 'Browser tab: 1, Title: "katalog"' },
        { type: 'image', data: BASE64, mimeType: 'image/png', _meta: { 'codex/imageDetail': 'original' } },
      ],
      isError: false,
    });
  }

  it('keeps no base64 run from an MCP image block, and says what it withheld', () => {
    const prompt = buildObservationPrompt({
      id: 12,
      tool_name: 'mcp__cua_repl__js',
      tool_input: JSON.stringify({ code: 'await tab.screenshot()' }),
      tool_output: mcpScreenshotOutcome(),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    expect(/A{200,}/.test(prompt)).toBe(false);
    expect(prompt).toContain('Browser tab: 1');
    expect(prompt).toContain('image data withheld from the observer');
    expect(prompt).toContain(String(BASE64.length));
    expect(prompt).toContain('image/png');
  });

  it('leaves an image block whose data is not a string alone', () => {
    const prompt = buildObservationPrompt({
      id: 13,
      tool_name: 'mcp__cua_repl__js',
      tool_input: JSON.stringify({}),
      tool_output: JSON.stringify({ content: [{ type: 'image', data: { ref: 'frame-1' } }] }),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });

    expect(prompt).toContain('frame-1');
    expect(prompt).not.toContain('image data withheld from the observer');
  });
});

describe('buildObservationPrompt elides an inlined data:image URL wherever it sits', () => {
  // A browser tool can return a screenshot as a plain string field of an
  // ordinary object — no content block around it.
  const BASE64 = '/9j/4AAQSkZJRgABAQAAAQ' + 'A'.repeat(200_000);

  function build(toolOutput: unknown) {
    return buildObservationPrompt({
      id: 14,
      tool_name: 'mcp__cua_repl__js',
      tool_input: JSON.stringify({}),
      tool_output: JSON.stringify(toolOutput),
      created_at_epoch: Date.now(),
      cwd: '/repo',
    });
  }

  it('replaces the payload with a marker that keeps the mime type and byte count', () => {
    const prompt = build({
      _meta: { 'codex/toolSurface': { screenshot: {
        pageUrl: 'http://127.0.0.1:8765/', tabId: '1', url: 'data:image/jpeg;base64,' + BASE64,
      } } },
    });

    expect(/A{200,}/.test(prompt)).toBe(false);
    expect(prompt).toContain(`data:image/jpeg;base64,<elided ${BASE64.length} bytes>`);
    expect(prompt).toContain('http://127.0.0.1:8765/');
    expect(prompt).toContain('"tabId":"1"');
  });

  it('elides an uppercase DATA: URL in a string the same way', () => {
    const prompt = build({ shots: ['DATA:image/png;base64,' + BASE64] });

    expect(/A{200,}/.test(prompt)).toBe(false);
    expect(prompt).toContain(`<elided ${BASE64.length} bytes>`);
  });

  it('leaves a small data URL alone — an icon is cheap and may carry signal', () => {
    const icon = 'data:image/png;base64,' + 'B'.repeat(100);
    const prompt = build({ favicon: icon });

    expect(prompt).toContain(icon);
  });

  it('leaves a data URL that is not an image alone', () => {
    const prompt = build({ note: 'data:text/plain;base64,' + 'C'.repeat(2_000) });

    expect(/C{2000}/.test(prompt)).toBe(true);
  });
});

describe('stripImagePayloadsFromField looks inside string values that are themselves JSON', () => {
  // A tool result can reach the observer serialized twice, or carry its
  // content blocks as JSON text inside a string field. The image is then not
  // an object in the parsed field, and no shape matched it.
  const BASE64 = '/9j/4AAQSkZJRgABAQAAAQ' + 'A'.repeat(200_000);
  const result = {
    content: [
      { type: 'text', text: 'Browser tab: 1, Title: "katalog"' },
      { type: 'image', data: BASE64, mimeType: 'image/png' },
    ],
    isError: false,
  };

  it('strips inside a double-encoded field', () => {
    const field = JSON.stringify(JSON.stringify(result));
    const out = stripImagePayloadsFromField(field);

    expect(typeof out).toBe('string');
    expect(/A{200,}/.test(out as string)).toBe(false);
    const inner = JSON.parse(out as string);
    expect(inner.content[0].text).toContain('Browser tab: 1');
    expect(inner.content[1]).toMatchObject({ type: 'image', bytes: BASE64.length, mimeType: 'image/png' });
  });

  it('strips inside a JSON string nested in an ordinary field, and re-serializes only that string', () => {
    const field = JSON.stringify({ exitCode: 0, stdout: JSON.stringify(result) });
    const out = stripImagePayloadsFromField(field) as { exitCode: number; stdout: string };

    expect(out.exitCode).toBe(0);
    expect(typeof out.stdout).toBe('string');
    expect(/A{200,}/.test(out.stdout)).toBe(false);
    expect(JSON.parse(out.stdout).content[0].text).toContain('Browser tab: 1');
  });

  it('returns the field it was given when a nested JSON string has no image in it', () => {
    const nested = JSON.stringify({ rows: Array.from({ length: 40 }, (_, i) => ({ id: i, name: `row ${i}` })) });
    const parsedField = { stdout: nested };
    expect(stripImagePayloadsFromField(parsedField)).toBe(parsedField);

    const textField = JSON.stringify(parsedField);
    expect(stripImagePayloadsFromField(textField)).toBe(textField);
  });

  it('does not parse a short string', () => {
    const short = JSON.stringify({ type: 'image', data: 'abc' });
    const parsedField = { note: short };
    expect(short.length).toBeLessThan(256);
    expect(stripImagePayloadsFromField(parsedField)).toBe(parsedField);
  });

  it('leaves a long string that only looks like JSON alone', () => {
    const parsedField = { stdout: '{ not json ' + 'x'.repeat(500) };
    expect(stripImagePayloadsFromField(parsedField)).toBe(parsedField);
  });
});

describe('stripImagePayloadsFromField is idempotent and bounded on the new shapes', () => {
  // A field is stripped twice: before the condense pass and again at prompt
  // build. The second pass must return what the first produced, unchanged.
  const BASE64 = '/9j/4AAQSkZJRgABAQAAAQ' + 'A'.repeat(200_000);
  const cases: Record<string, unknown> = {
    'MCP image block': { content: [{ type: 'image', data: BASE64, mimeType: 'image/png' }] },
    'data:image URL string': { screenshot: { tabId: '1', url: 'data:image/jpeg;base64,' + BASE64 } },
    'double-encoded field': JSON.stringify({ content: [{ type: 'image', data: BASE64 }] }),
  };

  for (const [name, payload] of Object.entries(cases)) {
    it(`a second pass leaves the ${name} as the first pass left it`, () => {
      const once = stripImagePayloadsFromField(JSON.stringify(payload));
      expect(once).not.toBe(JSON.stringify(payload));
      expect(stripImagePayloadsFromField(once)).toBe(once);
      expect(stripImagePayloadsFromField(JSON.stringify(once))).toBe(JSON.stringify(once));
    });
  }

  it('elides a data:image URL inside a nested JSON string', () => {
    const field = { stdout: JSON.stringify({ tabId: '1', url: 'data:image/png;base64,' + BASE64 }) };
    const out = stripImagePayloadsFromField(field) as { stdout: string };

    expect(JSON.parse(out.stdout)).toEqual({ tabId: '1', url: `data:image/png;base64,<elided ${BASE64.length} bytes>` });
  });

  it('parses a nested JSON string only within the depth guard', () => {
    const image = JSON.stringify({ type: 'image', data: BASE64 });
    const nest = (levels: number): unknown => {
      let node: unknown = image;
      for (let i = 0; i < levels; i++) node = { a: node };
      return node;
    };

    const shallow = nest(3);
    expect(stripImagePayloadsFromField(shallow)).not.toBe(shallow);
    const deep = nest(20);
    expect(stripImagePayloadsFromField(deep)).toBe(deep);
  });
});

describe('stripImagePayloadsFromField parses a nested JSON string only when it may hold an image', () => {
  const BASE64 = '/9j/4AAQSkZJRgABAQAAAQ' + 'A'.repeat(200_000);

  it('returns an image-free 300 KB JSON string untouched without parsing it', () => {
    // An accessibility tree mentions images in prose; that is not a payload.
    const rows = Array.from({ length: 3_000 }, (_, i) => ({ id: i, text: `image Igor ${i}`, path: `/assets/${i}.png` }));
    const nested = JSON.stringify({ rows });
    expect(nested.length).toBeGreaterThan(150_000);
    const field = { stdout: nested + ' '.repeat(Math.max(0, 300_000 - nested.length)) };
    const parse = spyOn(JSON, 'parse');
    try {
      expect(stripImagePayloadsFromField(field)).toBe(field);
      expect(parse).toHaveBeenCalledTimes(0);
    } finally {
      parse.mockRestore();
    }
  });

  it('still strips an image block nested two string levels deep, where its quotes are escaped', () => {
    const inner = JSON.stringify({ content: [{ type: 'image', data: BASE64 }], pad: 'p'.repeat(300) });
    const field = { stdout: JSON.stringify({ result: inner }) };
    const out = stripImagePayloadsFromField(field) as { stdout: string };

    expect(/A{200,}/.test(out.stdout)).toBe(false);
    expect(JSON.parse(JSON.parse(out.stdout).result).content[0]).toMatchObject({ type: 'image', bytes: BASE64.length });
  });
});

describe('observation fields are rendered once', () => {
  const observation = (tool_input: unknown, tool_output: unknown = 'ok') => ({
    id: 1, tool_name: 'Write', tool_input, tool_output, created_at_epoch: 0,
  });
  const payload = { file_path: '/a', content: 'x "q"\n\ty' };

  for (const [label, stored] of [
    ['an object', payload],
    ['stored JSON text', JSON.stringify(payload)],
    ['JSON text stringified again', JSON.stringify(JSON.stringify(payload))],
  ] as const) {
    it(`renders ${label} as one compact JSON object`, () => {
      const prompt = buildObservationPrompt(observation(stored));
      expect(prompt).toContain('<parameters>{"file_path":"/a"');
      expect(prompt).not.toContain('\\"file_path');
    });
  }

  it('never renders a payload longer than the escaped form the base sent', () => {
    const todos = Array.from({ length: 12 }, (_, i) => ({ content: `todo ${i} with some words`, status: 'pending', activeForm: `Doing todo ${i}` }));
    const lines = Array.from({ length: 200 }, (_, i) => `${i % 3 ? ' ' : '+'}line ${i} of the patch "quoted"`);
    const nested = Array.from({ length: 20 }, (_, i) => Array.from({ length: 20 }, (_, j) => i * j));
    const shapes: Record<string, unknown> = {
      TodoWrite: { todos },
      'Edit response': { filePath: '/a', oldString: 'a', newString: 'b', userModified: false, replaceAll: false },
      'Edit structuredPatch': { structuredPatch: [{ oldStart: 1, oldLines: 100, newStart: 1, newLines: 100, lines }] },
      'nested numeric array': nested,
      'plain string': 'just some text\nwith a "quote"',
      'doubly-encoded object': JSON.stringify({ a: [1, 2, { b: 'c' }] }),
    };
    for (const [label, x] of Object.entries(shapes)) {
      const stored = JSON.stringify(x);
      // The base sent JSON.stringify(stored) and the builder pretty-printed that string once more.
      const baseRendering = JSON.stringify(stored, null, 2);
      expect(baseRendering).toBe(JSON.stringify(JSON.stringify(x)));
      expect(renderObservationField(stored).length, label).toBeLessThanOrEqual(baseRendering.length);
    }
    expect(renderObservationField(JSON.stringify({ todos })).length)
      .toBeLessThan(JSON.stringify(JSON.stringify({ todos })).length);
  });

  it('renders text that is not JSON verbatim, with its real newlines', () => {
    for (const text of ['[INFO] started\nline two', '<condensed original_size_chars="9">\nsummary\n</condensed>', 'plain', '42']) {
      expect(renderObservationField(text)).toBe(text);
    }
  });

  it('unwraps a stored JSON string to its text', () => {
    expect(renderObservationField(JSON.stringify('hi'))).toBe('hi');
    expect(renderObservationField(JSON.stringify('line 1\nline 2'))).toBe('line 1\nline 2');
  });

  describe('compacts stored JSON text without a parse and re-serialize round trip', () => {
    const stringifyCalls = () => spyOn(JSON, 'stringify');

    it('copies every number and string token byte for byte, and keeps duplicate keys', () => {
      const cases: Array<[string, string, string]> = [
        ['integer past 2^53', '{ "id": 1180000000000000001, "ok": true }', '{"id":1180000000000000001,"ok":true}'],
        ['digits a double cannot hold', '[ 0.10000000000000001 , 1.0 , -0 ]', '[0.10000000000000001,1.0,-0]'],
        ['duplicate keys', '{ "a": 1, "a": 2, "b": { "c": 3, "c": 4 } }', '{"a":1,"a":2,"b":{"c":3,"c":4}}'],
        ['Python-style exponents', '[1e-05, 1E5, 1e21]', '[1e-05,1E5,1e21]'],
        ['whitespace inside strings', '{ "s": "a  b\\n \\" c", "t": "x\\\\" }', '{"s":"a  b\\n \\" c","t":"x\\\\"}'],
        ['already compact', '{"a":[1,2,{"b":null}]}', '{"a":[1,2,{"b":null}]}'],
      ];
      for (const [label, stored, expected] of cases) {
        const stringify = stringifyCalls();
        let rendered: string;
        try {
          rendered = renderObservationField(stored);
          // Execution witness: the compaction path ran and no JSON.stringify re-serialized the value.
          expect(stringify, label).toHaveBeenCalledTimes(0);
        } finally {
          stringify.mockRestore();
        }
        expect(rendered, label).toBe(expected);
        // The base sent JSON.stringify(stored); computed here directly, not through the renderer.
        expect(rendered.length, label).toBeLessThanOrEqual(JSON.stringify(stored).length);
      }
    });

    it('unwraps a doubly encoded object by decoding the string literal only', () => {
      const text = '{"id":1180000000000000001,"x":[1e-05]}';
      const once = JSON.stringify(text);
      const twice = JSON.stringify(once);
      for (const stored of [once, twice]) {
        expect(renderObservationField(stored)).toBe(text);
        expect(renderObservationField(stored).length).toBeLessThanOrEqual(JSON.stringify(stored).length);
      }
    });

    it('compacts a pretty-printed object and a stringified pretty-printed object', () => {
      const pretty = '{\n  "a": 1180000000000000001,\n  "list": [\n    1e-05,\n    "x y"\n  ]\n}\n';
      const expected = '{"a":1180000000000000001,"list":[1e-05,"x y"]}';
      expect(renderObservationField(pretty)).toBe(expected);
      expect(renderObservationField(JSON.stringify(pretty))).toBe(expected);
    });

    it('emits non-JSON text verbatim, including text that opens like JSON', () => {
      for (const text of ['plain text  with  spaces', '[INFO] started\n  line two', '{not json}', '{ "a": 1 ', '  42  ']) {
        expect(renderObservationField(text)).toBe(text);
      }
    });

    it('never renders longer than the base expression, and keeps its numbers, on real tool shapes', () => {
      const todos = Array.from({ length: 12 }, (_, i) => ({ content: `todo ${i} with some words`, status: 'pending', activeForm: `Doing todo ${i}` }));
      const lines = Array.from({ length: 50 }, (_, i) => `${i % 3 ? ' ' : '+'}line ${i} of the patch "quoted"`);
      const shapes: Record<string, unknown> = {
        'Edit structuredPatch': { structuredPatch: [{ oldStart: 1, oldLines: 50, newStart: 1, newLines: 50, lines }] },
        'TodoWrite 12 todos': { todos },
      };
      for (const [label, shape] of Object.entries(shapes)) {
        for (const stored of [JSON.stringify(shape), JSON.stringify(shape, null, 2), JSON.stringify(JSON.stringify(shape))]) {
          const rendered = renderObservationField(stored);
          expect(rendered.length, label).toBeLessThanOrEqual(JSON.stringify(stored).length);
          expect(rendered, label).toBe(JSON.stringify(shape));
        }
      }
    });

    it('re-serializes only when an image payload had to be withheld', () => {
      const BASE64 = 'A'.repeat(400);
      const stored = `{ "content": [ { "type": "image", "data": "${BASE64}", "mimeType": "image/png" } ], "n": 7 }`;
      const stringify = stringifyCalls();
      let rendered: string;
      try {
        rendered = renderObservationField(stored);
        expect(stringify).toHaveBeenCalled();
      } finally {
        stringify.mockRestore();
      }
      expect(rendered).not.toContain(BASE64);
      expect(JSON.parse(rendered)).toMatchObject({ n: 7, content: [{ type: 'image' }] });
    });
  });

  it('keeps today\'s rendering of empty and null fields', () => {
    expect(renderObservationField(undefined)).toBe('');
    expect(renderObservationField(null)).toBe('null');
    expect(renderObservationField('{}')).toBe('{}');
  });

  it('stops after three layers of JSON text', () => {
    let text = 'x';
    for (let i = 0; i < 5; i++) text = JSON.stringify(text);
    expect(typeof decodeObservationField(text)).toBe('string');
    expect(renderObservationField(text)).toBe(JSON.stringify(JSON.stringify('x')));
  });

  it('cuts the rendered text, with a marker that states the rendered size', () => {
    const body = 'line\n'.repeat(2000);
    const parts = buildObservationPromptParts(observation(JSON.stringify(body)), 1000);
    expect(parts.parameters).toMatch(/<elided chars="\d+" original_size_chars="/);
    expect(parts.parameters).toContain(`original_size_chars="${body.length}"`);
    expect(parts.parameters).toContain('line\nline\n');
  });

  it('does not cut a field that fits once rendered but would not while escaped', () => {
    const body = 'a\n'.repeat(400);
    expect(JSON.stringify(body).length).toBeGreaterThan(700);
    const parts = buildObservationPromptParts(observation(JSON.stringify(body)), 810);
    expect(parts.parameters).toBe(body);
  });
});

describe('one instruction footer per prompt', () => {
  const partsFor = (name: string, output = 'ok', restate = false) => buildObservationPromptParts(
    { id: 1, tool_name: name, tool_input: { n: name }, tool_output: output, created_at_epoch: 0 }, undefined, restate);

  it('makes a batch of one byte-identical to the single prompt', () => {
    const parts = partsFor('Read');
    expect(renderObservationBatch([{ parts }])).toBe(renderObservationPrompt(parts));
    expect(renderObservationPrompt(parts)).toContain('if this tool use should be skipped.');
  });

  it('closes a batch of three with one footer', () => {
    const prompt = renderObservationBatch([partsFor('A'), partsFor('B'), partsFor('C')].map(parts => ({ parts })));
    expect(prompt.split('Return either one or more').length - 1).toBe(1);
    expect(prompt.split('</observed_from_primary_session>').length - 1).toBe(3);
    expect(prompt.endsWith('then discarded.')).toBe(true);
    expect(prompt).toContain('these tool uses');
  });

  it('shows the redaction hint and the schema reminder once, whichever item asks', () => {
    const prompt = renderObservationBatch([
      { parts: partsFor('A', 'ok', true) },
      { parts: partsFor('B', "<redacted type='secret'>") },
    ]);
    expect(prompt.split('Your previous reply used tags outside the observation format').length - 1).toBe(1);
    expect(prompt.split(REDACTION_MARKER_HINT).length - 1).toBe(1);
  });
});
