
import { retainTextHeadTail } from '../shared/text-truncation.js';
import { logger } from '../utils/logger.js';
import { REDACTION_MARKER_HINT, hasRedactionMarker } from '../utils/redaction.js';
import type { ModeConfig } from '../services/domain/types.js';
import type { RequiredPromptKey } from '../services/domain/mode-validation.js';

export const SUMMARY_MODE_MARKER = 'MODE SWITCH: PROGRESS SUMMARY';

export interface Observation {
  id: number;
  tool_name: string;
  /** Parsed value, or the stored JSON text; rendered once by renderObservationField. */
  tool_input: unknown;
  tool_output: unknown;
  created_at_epoch: number;
  cwd?: string;
}

export interface SDKSession {
  id: number;
  memory_session_id: string | null;
  project: string;
  user_prompt: string;
  last_assistant_message?: string;
}

function getPrompt(mode: ModeConfig, key: RequiredPromptKey): string {
  const prompt = mode.prompts?.[key];
  const allowEmpty = key === 'format_examples' || key === 'xml_file_placeholder';
  if (typeof prompt !== 'string' || (!allowEmpty && !prompt.trim())) {
    throw new Error(`Mode "${mode.id ?? mode.name}" is missing prompt "${key}"`);
  }
  return prompt;
}

function observationSkeleton(mode: ModeConfig): string {
  return `${getPrompt(mode, 'output_format_header')}

<observation>
  <type>[ ${mode.observation_types.map(t => t.id).join(' | ')} ]</type>
  <!--
    ${getPrompt(mode, 'type_guidance')}
  -->
  <title>${getPrompt(mode, 'xml_title_placeholder')}</title>
  <subtitle>${getPrompt(mode, 'xml_subtitle_placeholder')}</subtitle>
  <facts>
    <fact>${getPrompt(mode, 'xml_fact_placeholder')}</fact>
    <fact>${getPrompt(mode, 'xml_fact_placeholder')}</fact>
    <fact>${getPrompt(mode, 'xml_fact_placeholder')}</fact>
  </facts>
  <!--
    ${getPrompt(mode, 'field_guidance')}
  -->
  <narrative>${getPrompt(mode, 'xml_narrative_placeholder')}</narrative>
  <concepts>
    <concept>${getPrompt(mode, 'xml_concept_placeholder')}</concept>
    <concept>${getPrompt(mode, 'xml_concept_placeholder')}</concept>
  </concepts>
  <!--
    ${getPrompt(mode, 'concept_guidance')}
  -->
  <files_read>
    <file>${getPrompt(mode, 'xml_file_placeholder')}</file>
    <file>${getPrompt(mode, 'xml_file_placeholder')}</file>
  </files_read>
  <files_modified>
    <file>${getPrompt(mode, 'xml_file_placeholder')}</file>
    <file>${getPrompt(mode, 'xml_file_placeholder')}</file>
  </files_modified>
</observation>
${getPrompt(mode, 'format_examples')}

${getPrompt(mode, 'footer')}`;
}

/**
 * The observer instructions every init and continuation prompt opens with.
 *
 * A provider prompt cache (OpenRouter, the hosted gateway) hits only on a
 * byte-identical prefix. This block depends on the mode alone, so it goes
 * first and everything per-session (prior context, the user's request, the
 * continuation greeting, dates, project names) follows it: every generation,
 * session and user then shares one cacheable start.
 */
function observerInstructions(mode: ModeConfig): string {
  return `${getPrompt(mode, 'system_identity')}

${getPrompt(mode, 'observer_role')}

${getPrompt(mode, 'spatial_awareness')}

${getPrompt(mode, 'recording_focus')}

${getPrompt(mode, 'skip_guidance')}

${observationSkeleton(mode)}`;
}

export function buildInitPrompt(
  project: string,
  sessionId: string,
  userPrompt: string,
  mode: ModeConfig,
  priorContext: string = '',
): string {
  return `${observerInstructions(mode)}
${wrapPriorContext(priorContext)}

<observed_from_primary_session>
  <user_request>${userPrompt}</user_request>
  <requested_at>${new Date().toISOString().split('T')[0]}</requested_at>
</observed_from_primary_session>

${getPrompt(mode, 'header_memory_start')}`;
}

/**
 * Wrap the session-start context block for a generation that begins partway
 * through a session (#3800).
 *
 * The text comes from `generateContext` — the same builder the SessionStart
 * hook uses to tell a brand-new Claude Code session what happened before it.
 * An observer generation that starts after a recycle is in exactly that
 * position, so it gets exactly that context rather than a second, parallel
 * rendering of the same rows.
 *
 * Returns '' when there is nothing yet, so a first generation is unchanged.
 */
export function wrapPriorContext(priorContext: string): string {
  const trimmed = priorContext.trim();
  if (!trimmed) {
    return '';
  }

  return `
<session_start_context>
${trimmed}
</session_start_context>

The context above is what you have already recorded for this work. Continue from
there: do not re-record it, and do not treat its absence from the conversation
above as meaning the work did not happen.`;
}

// Per-field character budget for the <parameters> / <outcome> blocks in an
// observation prompt. Each field is allowed up to OBS_PROMPT_FIELD_MAX_CHARS;
// content past that is replaced with a head + tail slice plus an explicit
// <elided ...> marker so the observer model can see *that* truncation
// happened (and won't fabricate detail about the missing range).
//
// 16k chars ≈ ~4k tokens (4 chars/token rough estimate). Two fields per
// observation → ~8k tokens of variable input. With a 128k-token observer
// model that leaves ample room for the system prompt, conversation
// history, and the model's own response — and prevents a single oversized
// Read tool result (issue #2468 reports a 130k-char file) from blowing
// the entire context window and forcing the SDK session to abort with
// "prompt is too long".
//
// Head/tail ratio (60% / 30%) keeps the start of the field (where most
// tools put their canonical signal — file path, error message, command
// header) and the tail (where errors / final-line context typically sit)
// while dropping the middle. The 10% remainder is the elision marker.
export const OBS_PROMPT_FIELD_MAX_CHARS = 16_000;
const OBS_PROMPT_FIELD_HEAD_RATIO = 0.6;
const OBS_PROMPT_FIELD_TAIL_RATIO = 0.3;

// Image content blocks carry base64 payloads that are worthless to a text
// observer and ruinously expensive to carry. Two things compound (#3730):
// truncateObservationField keeps the head and tail of an oversized field, so
// what survives a screenshot is thousands of characters of base64 rather than
// the caption beside it; and the prompt is appended to
// session.conversationHistory, which every later observation in the session
// re-sends in full. A browser-automation session taking a few hundred
// screenshots replays all of it, every time.
//
// Stripping generically, on the shape of the content block, rather than by
// tool name: CLAUDE_MEM_SKIP_TOOLS needs every screenshot-producing tool
// enumerated ahead of time, and it drops the observation entirely instead of
// keeping the part that has signal.
const MAX_SANITIZE_DEPTH = 12;

// URI schemes are case-insensitive. A `DATA:image/png;base64,…` source is the
// same inlined payload as `data:` — Greptile reproduced the bypass on #3762.
function isDataUrl(url: string): boolean {
  return url.slice(0, 5).toLowerCase() === 'data:';
}

// A field is stripped twice — once before the condense pass, once when the
// prompt is built — so a block that has already been elided has to survive the
// second pass as it is, rather than losing the byte count it recorded.
function isElided(container: Record<string, unknown>): boolean {
  return typeof container.elided === 'string';
}

function elideImageSource(source: Record<string, unknown>, dataKey: string = 'data'): Record<string, unknown> {
  const data = source[dataKey];
  const elided: Record<string, unknown> = { elided: 'image data withheld from the observer' };
  if (typeof source.media_type === 'string') elided.media_type = source.media_type;
  if (typeof data === 'string') elided.bytes = data.length;
  return elided;
}

// A screenshot can also arrive as a bare string field of an ordinary object
// ({ screenshot: { pageUrl, tabId, url: 'data:image/jpeg;base64,…' } }), with
// no content block around it. Below this size a data URL is an icon, not a
// payload worth withholding.
const DATA_IMAGE_URL_ELIDE_MIN_CHARS = 1024;
const DATA_IMAGE_URL_PREFIX = /^data:(image\/[^;,]+)[^,]*;base64,/i;

function elideDataImageUrl(value: string): string {
  if (value.length < DATA_IMAGE_URL_ELIDE_MIN_CHARS) return value;
  // Matched on the head only: the prefix is short, and a regex run over a
  // few hundred KB of base64 is the cost this exists to avoid.
  const prefix = DATA_IMAGE_URL_PREFIX.exec(value.slice(0, 256));
  if (!prefix) return value;
  return `data:${prefix[1]};base64,<elided ${value.length - prefix[0].length} bytes>`;
}

// A tool result can reach the observer serialized twice, or carry its content
// blocks as JSON text inside a string field. The image is then a string, not
// an object, and no shape above can match it. Only a long string that opens
// like JSON is worth a parse; it is re-serialized only when something in it
// was stripped, so every other string keeps the encoding it arrived with.
const NESTED_JSON_MIN_CHARS = 256;

// Every shape stripped here names an image: an `"image"` type (its closing
// quote escaped once per level of encoding), `image_url`, or a data:image URL.
// A string with none of them holds no payload, so it is not worth a parse and
// a walk, which would otherwise run twice per field (greptile review).
const IMAGE_PAYLOAD_MARKER = /image(?:"|\\|_url)|data:image\//i;

function stripImagePayloadsFromString(value: string, depth: number): string {
  const elided = elideDataImageUrl(value);
  if (elided !== value) return elided;
  if (depth > MAX_SANITIZE_DEPTH || value.length <= NESTED_JSON_MIN_CHARS) return value;
  if (value[0] !== '{' && value[0] !== '[') return value;
  if (!IMAGE_PAYLOAD_MARKER.test(value)) return value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return value;
  }
  const stripped = stripImagePayloads(parsed, depth + 1);
  return stripped === parsed ? value : JSON.stringify(stripped);
}

function stripImagePayloads(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return stripImagePayloadsFromString(value, depth);
  if (depth > MAX_SANITIZE_DEPTH || value === null || typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((entry) => {
      const next = stripImagePayloads(entry, depth + 1);
      if (next !== entry) changed = true;
      return next;
    });
    return changed ? mapped : value;
  }

  const record = value as Record<string, unknown>;

  // Anthropic content block: { type: 'image', source: { data: '<base64>' } }.
  // A url-backed source is the same case as OpenAI's plain http URL — short,
  // and it carries signal — so only an inlined payload is removed.
  const source = record.source;
  if (record.type === 'image' && source !== null && typeof source === 'object') {
    const record_source = source as Record<string, unknown>;
    if (isElided(record_source)) return value;
    const url = record_source.url;
    if (typeof url === 'string' && !isDataUrl(url)) {
      return value;
    }
    return { type: 'image', source: elideImageSource(record_source) };
  }

  // Claude Code's Read returns an image file as
  // { type: 'image', file: { base64: '<base64>' } } — no `source`, so the
  // block above never matched it and a video frame or screenshot read off
  // disk went to the model whole (#3606).
  const file = record.file;
  if (record.type === 'image' && file !== null && typeof file === 'object') {
    const record_file = file as Record<string, unknown>;
    if (isElided(record_file)) return value;
    if (typeof record_file.base64 === 'string') {
      return { type: 'image', file: elideImageSource(record_file, 'base64') };
    }
  }

  // MCP tool result: { type: 'image', data: '<base64>', mimeType } — the bytes
  // sit on the block itself, so neither branch above matched it and a
  // browser-automation screenshot went to the condense pass whole.
  if (record.type === 'image' && typeof record.data === 'string') {
    const elided: Record<string, unknown> = { type: 'image', ...elideImageSource(record) };
    if (typeof record.mimeType === 'string') elided.mimeType = record.mimeType;
    return elided;
  }

  // OpenAI content block: { type: 'image_url', image_url: { url: 'data:...' } }.
  const imageUrl = record.image_url;
  if (record.type === 'image_url' && imageUrl !== null && typeof imageUrl === 'object') {
    if (isElided(imageUrl as Record<string, unknown>)) return value;
    const url = (imageUrl as Record<string, unknown>).url;
    // A plain http(s) URL is short and can carry signal; only a data: URL is
    // the inlined payload this exists to remove.
    if (typeof url === 'string' && isDataUrl(url)) {
      return {
        type: 'image_url',
        image_url: { elided: 'image data withheld from the observer', bytes: url.length },
      };
    }
    return value;
  }

  // Identity is the signal that nothing was stripped, so it is preserved all
  // the way up: callers rely on an untouched payload staying the very object
  // they passed in, and `stripImagePayloadsFromField` uses it to decide
  // whether a field needs re-encoding at all.
  const out: Record<string, unknown> = {};
  let changed = false;
  for (const [key, entry] of Object.entries(record)) {
    const next = stripImagePayloads(entry, depth + 1);
    if (next !== entry) changed = true;
    out[key] = next;
  }
  return changed ? out : value;
}

/**
 * Strip the image payloads out of one observation field.
 *
 * The stripper matches on the *shape* of a content block, so it has to be
 * handed parsed JSON. A field does not arrive that way: the ingest boundary
 * stores a tool payload as JSON text (`http/shared.ts` JSON.stringify()s it),
 * so what reaches the worker is a string. Passing that string straight to
 * `stripImagePayloads` returns it unchanged — which is why the sanitizer never
 * fired on a real observation, only in tests that build the field themselves.
 *
 * Text that is not JSON is returned as-is; it has no content blocks to find.
 */
export function stripImagePayloadsFromField(value: unknown): unknown {
  if (typeof value !== 'string') return stripImagePayloads(value);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return value;
  }
  const stripped = stripImagePayloads(parsed);
  // No image in it: hand back the original text, so every field that did not
  // need this is encoded exactly as it was before.
  return stripped === parsed ? value : stripped;
}

// A field is stored as JSON text (the ingest boundary stringifies it) and a
// caller that stringifies the stored text again adds one more layer. Three
// layers cover stored text plus a stringify or two on the way in.
const MAX_FIELD_DECODE_LAYERS = 3;

/**
 * Peel the JSON text a field arrives wrapped in. Only text that opens like a
 * JSON object, array or string is parsed; anything else, or text that fails to
 * parse (a log line such as "[INFO] x"), is returned as it is.
 */
export function decodeObservationField(value: unknown): unknown {
  let current = value;
  for (let layer = 0; layer < MAX_FIELD_DECODE_LAYERS; layer++) {
    if (typeof current !== 'string') return current;
    const first = current.trimStart()[0];
    if (first !== '{' && first !== '[' && first !== '"') return current;
    try {
      current = JSON.parse(current);
    } catch {
      return current;
    }
  }
  return current;
}

/** JSON insignificant whitespace (RFC 8259 section 2). */
function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/**
 * Remove the insignificant whitespace from text that is already known to be
 * valid JSON, without parsing it: every string and number token is copied
 * byte for byte, so digits past 2^53, spellings such as `1e-05` and
 * duplicate object keys all survive, which a parse and re-serialize loses.
 */
function compactJsonText(text: string): string {
  let out = '';
  let keepFrom = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x22) {
      i++;
      while (text.charCodeAt(i) !== 0x22) i += text.charCodeAt(i) === 0x5c ? 2 : 1;
      i++;
    } else if (isJsonWhitespace(code)) {
      out += text.slice(keepFrom, i);
      while (i < text.length && isJsonWhitespace(text.charCodeAt(i))) i++;
      keepFrom = i;
    } else {
      i++;
    }
  }
  return out + text.slice(keepFrom);
}

/** Strip the string-literal layers a stored field may be wrapped in, decoding each literal only. */
function unwrapJsonStringLayers(text: string): string {
  let current = text;
  for (let layer = 0; layer < MAX_FIELD_DECODE_LAYERS; layer++) {
    if (current.trimStart()[0] !== '"') return current;
    try {
      const decoded: unknown = JSON.parse(current);
      if (typeof decoded !== 'string') return current;
      current = decoded;
    } catch {
      return current;
    }
  }
  return current;
}

/**
 * The text the observer reads for one payload field, encoded once: a string
 * verbatim, anything else as compact JSON (indentation only adds characters
 * that every cap and budget counts). Image payloads are withheld.
 * Every size check on a field measures this text, not the stored form.
 *
 * A stored field is JSON text. It is never parsed and re-serialized unless an
 * image payload had to be removed from it: parsing would round large integers
 * through a double, collapse duplicate keys and rewrite number spellings
 * (`1e-05`, `1E5`) into longer ones. Text that is a JSON object or array is
 * only compacted lexically; text that is not JSON is returned as it is.
 */
export function renderObservationField(value: unknown): string {
  if (typeof value !== 'string') {
    const stripped = stripImagePayloads(value);
    if (typeof stripped === 'string') return stripped;
    // JSON.stringify returns undefined for undefined / functions / symbols.
    return JSON.stringify(stripped) ?? '';
  }
  const text = unwrapJsonStringLayers(value);
  const first = text.trimStart()[0];
  if (first !== '{' && first !== '[') return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const stripped = stripImagePayloads(parsed);
  return stripped === parsed ? compactJsonText(text) : (JSON.stringify(stripped) ?? '');
}

function truncateObservationField(rendered: string, maxChars: number = OBS_PROMPT_FIELD_MAX_CHARS): string {
  const raw = rendered;
  if (raw.length <= maxChars) return raw;
  const headChars = Math.max(0, Math.floor(maxChars * OBS_PROMPT_FIELD_HEAD_RATIO));
  const tailChars = Math.max(0, Math.floor(maxChars * OBS_PROMPT_FIELD_TAIL_RATIO));
  const { head, tail } = retainTextHeadTail(raw, headChars, tailChars);
  const elidedChars = Math.max(0, raw.length - head.length - tail.length);
  return `${head}\n... <elided chars="${elidedChars}" original_size_chars="${raw.length}" reason="oversize" /> ...\n${tail}`;
}

/**
 * `fieldMaxChars` caps each of <parameters> and <outcome>; callers pass the
 * observer model's window-aware cap (observationFieldMaxChars).
 */
export function buildObservationPrompt(
  obs: Observation,
  fieldMaxChars: number = OBS_PROMPT_FIELD_MAX_CHARS,
  /** The previous reply drifted off the schema (#3461): restate it once. */
  restateSchema: boolean = false,
): string {
  return renderObservationPrompt(buildObservationPromptParts(obs, fieldMaxChars, restateSchema));
}

/**
 * An observation prompt before rendering, with the tool payload kept apart
 * from the wrapper, so a provider can bound the payload without cutting into
 * tag text a tool's own output may contain (Codex batching).
 */
export interface ObservationPromptParts {
  header: string;
  parameters: string;
  outcome: string;
  restateSchema: boolean;
}

export function buildObservationPromptParts(
  obs: Observation,
  fieldMaxChars: number = OBS_PROMPT_FIELD_MAX_CHARS,
  restateSchema: boolean = false,
): ObservationPromptParts {
  return {
    header: `<observed_from_primary_session>
  <what_happened>${obs.tool_name}</what_happened>
  <occurred_at>${new Date(obs.created_at_epoch).toISOString()}</occurred_at>${obs.cwd ? `\n  <working_directory>${obs.cwd}</working_directory>` : ''}`,
    parameters: truncateObservationField(renderObservationField(obs.tool_input), fieldMaxChars),
    outcome: truncateObservationField(renderObservationField(obs.tool_output), fieldMaxChars),
    restateSchema,
  };
}

/** One tool use as the observer sees it, without the instructions that follow it. */
export function renderObservationBody(parts: ObservationPromptParts): string {
  return `${parts.header}
  <parameters>${parts.parameters}</parameters>
  <outcome>${parts.outcome}</outcome>
</observed_from_primary_session>`;
}

/**
 * The instructions that close a prompt, once however many tool uses precede
 * them. A redaction hint appears when any use carries a marker, and the schema
 * reminder when any use asks for it. Wording turns plural for a batch so a
 * reply covers every use rather than only the last.
 */
export function renderObservationFooter(parts: ObservationPromptParts[]): string {
  const many = parts.length > 1;
  const redactionHint = parts.some(part => hasRedactionMarker(part.parameters + part.outcome))
    ? `\n${REDACTION_MARKER_HINT}\n` : '';
  const restateSchema = parts.some(part => part.restateSchema);
  const blocks = many ? 'in the tool uses above' : 'above';
  const skipped = many ? 'if any of these tool uses should be skipped' : 'if this tool use should be skipped';
  const complete = many ? 'complete these tool uses' : 'complete this tool use';

  return `If a <parameters> or <outcome> block ${blocks} contains an "<elided chars=... />" marker, that field was truncated to fit the observer's context window. Describe only what you can see in the kept portion and do not infer details about the elided range.
${redactionHint}
Return either one or more <observation>...</observation> blocks, or <skip_summary reason="noise" /> ${skipped}.
Concrete debugging findings from logs, queue state, database rows, session routing, or code-path inspection count as durable discoveries and should be recorded.
Never reply with an empty response, or with prose such as "Skipping", "No substantive tool executions", or any explanation outside XML. Only <observation> blocks or the <skip_summary /> sentinel ${complete}; anything else is asked again once, then discarded.${restateSchema ? `\n${OBSERVATION_SCHEMA_REMINDER}` : ''}`;
}

/** Tool uses in order, each optionally preceded by a prefix, then one footer. */
export function renderObservationBatch(items: Array<{ parts: ObservationPromptParts; prefix?: string }>): string {
  const bodies = items.map(item => (item.prefix ?? '') + renderObservationBody(item.parts));
  return `${bodies.join('\n\n')}\n\n${renderObservationFooter(items.map(item => item.parts))}`;
}

export function renderObservationPrompt(parts: ObservationPromptParts): string {
  return renderObservationBatch([{ parts }]);
}

/** Restated once after a reply that used tags outside the observation schema (#3461). */
export const OBSERVATION_SCHEMA_REMINDER =
  'Your previous reply used tags outside the observation format. Use only <type>, <title>, <subtitle>, <facts>, <narrative>, <concepts>, <files_read> and <files_modified> inside each <observation>.';

export function buildSummaryPrompt(session: SDKSession, mode: ModeConfig): string {
  const lastAssistantMessage = session.last_assistant_message || (() => {
    logger.error('SDK', 'Missing last_assistant_message in session for summary prompt', {
      sessionId: session.id
    });
    return '';
  })();

  return `--- ${SUMMARY_MODE_MARKER} ---
⚠️ CRITICAL TAG REQUIREMENT — READ CAREFULLY:
• You MUST wrap your ENTIRE response in <summary>...</summary> tags.
• Do NOT use <observation> tags. <observation> output will be DISCARDED and cause a system error.
• The ONLY accepted root tag is <summary>. Any other root tag is a protocol violation.

${getPrompt(mode, 'header_summary_checkpoint')}
${getPrompt(mode, 'summary_instruction')}

${getPrompt(mode, 'summary_context_label')}
${lastAssistantMessage}
${hasRedactionMarker(lastAssistantMessage) ? `\n${REDACTION_MARKER_HINT}\n` : ''}
${getPrompt(mode, 'summary_format_instruction')}
<summary>
  <request>${getPrompt(mode, 'xml_summary_request_placeholder')}</request>
  <investigated>${getPrompt(mode, 'xml_summary_investigated_placeholder')}</investigated>
  <learned>${getPrompt(mode, 'xml_summary_learned_placeholder')}</learned>
  <completed>${getPrompt(mode, 'xml_summary_completed_placeholder')}</completed>
  <next_steps>${getPrompt(mode, 'xml_summary_next_steps_placeholder')}</next_steps>
  <notes>${getPrompt(mode, 'xml_summary_notes_placeholder')}</notes>
</summary>

REMINDER: Your response MUST use <summary> as the root tag, NOT <observation>.
If there is genuinely nothing to summarize, reply with exactly <skip_summary reason="nothing durable" /> instead of an empty response or prose.
${getPrompt(mode, 'summary_footer')}`;
}

export function buildContinuationPrompt(
  userPrompt: string,
  promptNumber: number,
  contentSessionId: string,
  mode: ModeConfig,
  priorContext: string = '',
): string {
  return `${observerInstructions(mode)}

${getPrompt(mode, 'continuation_greeting')}
${wrapPriorContext(priorContext)}

<observed_from_primary_session>
  <user_request>${userPrompt}</user_request>
  <requested_at>${new Date().toISOString().split('T')[0]}</requested_at>
</observed_from_primary_session>

${getPrompt(mode, 'continuation_instruction')}

${getPrompt(mode, 'header_memory_continued')}`;
}

/** The user-request block buildInitPrompt and buildContinuationPrompt embed. */
const USER_REQUEST_BLOCK = /<observed_from_primary_session>\s*<user_request>[\s\S]*?<\/observed_from_primary_session>/;

/**
 * Split an init or continuation prompt into the observer's instructions and
 * the user's request (#3868). HTTP providers send the instructions as the
 * system message and the request as the first user turn: a small model keeps
 * the output schema in view that way, where the same text sent as one user
 * turn drifts out of its attention as the conversation grows. `userRequest`
 * is null when the prompt carries no request block.
 */
export function splitFramingPrompt(prompt: string): { instructions: string; userRequest: string | null } {
  const match = prompt.match(USER_REQUEST_BLOCK);
  if (!match) {
    return { instructions: prompt, userRequest: null };
  }
  return {
    instructions: prompt.replace(match[0], '').replace(/\n{3,}/g, '\n\n').trim(),
    userRequest: match[0],
  };
}

/** Longest user request a stateless request carries; the rest is cut with a marker. */
export const STATELESS_USER_REQUEST_MAX_CHARS = 1_000;
/** Titles of this session's newest notes carried into each stateless observation request. */
export const STATELESS_RECENT_NOTE_TITLES = 10;
/** Notes (title and subtitle) a stateless summary request is built from. */
export const STATELESS_SUMMARY_NOTES = 20;
/** Longest last assistant message a stateless summary request carries. */
export const STATELESS_LAST_ASSISTANT_MAX_CHARS = 4_000;

/**
 * Closes the stateless system block. Fixed text: the block must stay
 * byte-identical across sessions, hosts and requests so a provider prompt
 * cache holds one entry for all of them.
 */
const STATELESS_NOTE = `Every request is independent: there are no earlier turns. Titles in a <recorded_notes> block are already recorded for this work; do not record them again. A <session_notes> block lists what was recorded for the work so far. A trailing "[clamped: N more chars]" means the text was cut for length.`;

export interface StatelessObserverRequest {
  system: string;
  user: string;
}

export interface StatelessNote {
  title: string;
  subtitle?: string | null;
}

/**
 * Keep the first `maxChars` of `text` and say how much was cut. The marker
 * sits outside the cap, so a request is at most `maxChars` plus the marker.
 * Text of `maxChars` or fewer is returned unchanged.
 */
export function clampStatelessText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const { head } = retainTextHeadTail(text, maxChars, 0);
  return `${head}\n[clamped: ${text.length - head.length} more chars]`;
}

/** The fixed system block of a stateless request: the mode's instructions and a note on independence. */
export function buildStatelessSystemPrompt(mode: ModeConfig): string {
  return `${observerInstructions(mode)}\n\n${STATELESS_NOTE}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function statelessRequestBlock(userPrompt: string): string {
  return `<observed_from_primary_session>
  <user_request>${clampStatelessText(userPrompt, STATELESS_USER_REQUEST_MAX_CHARS)}</user_request>
</observed_from_primary_session>`;
}

/**
 * One observation request that needs no earlier turn: the clamped user
 * request, the titles of this session's newest notes (oldest first; only the
 * last STATELESS_RECENT_NOTE_TITLES are kept) and the rendered batch. Pure:
 * no clock, mode registry or settings.
 */
export function buildStatelessObservationRequest(input: {
  mode: ModeConfig;
  userPrompt: string;
  recentNoteTitles: string[];
  batch: string;
}): StatelessObserverRequest {
  const titles = input.recentNoteTitles.map(oneLine).filter(Boolean).slice(-STATELESS_RECENT_NOTE_TITLES);
  const recorded = titles.length > 0
    ? `\n\n<recorded_notes>\n${titles.map(title => `- ${title}`).join('\n')}\n</recorded_notes>`
    : '';
  return {
    system: buildStatelessSystemPrompt(input.mode),
    user: `${statelessRequestBlock(input.userPrompt)}${recorded}\n\n${input.batch}`,
  };
}

/**
 * One summary request built from the session's stored notes (the newest
 * STATELESS_SUMMARY_NOTES, oldest first) and the clamped last assistant
 * message, in place of the conversation a stateful summary turn rides on.
 */
export function buildStatelessSummaryRequest(input: {
  mode: ModeConfig;
  userPrompt: string;
  notes: StatelessNote[];
  lastAssistantMessage: string;
  /** Names the session in the missing-message log line only. */
  sessionDbId?: number;
}): StatelessObserverRequest {
  const lines = input.notes
    .map(note => ({ title: oneLine(note.title), subtitle: oneLine(note.subtitle ?? '') }))
    .filter(note => note.title)
    .slice(-STATELESS_SUMMARY_NOTES)
    .map(note => (note.subtitle ? `- ${note.title} - ${note.subtitle}` : `- ${note.title}`));
  const notes = lines.length > 0 ? `\n\n<session_notes>\n${lines.join('\n')}\n</session_notes>` : '';
  const summary = buildSummaryPrompt({
    id: input.sessionDbId ?? 0,
    memory_session_id: null,
    project: '',
    user_prompt: input.userPrompt,
    last_assistant_message: clampStatelessText(input.lastAssistantMessage, STATELESS_LAST_ASSISTANT_MAX_CHARS),
  }, input.mode);
  return {
    system: buildStatelessSystemPrompt(input.mode),
    user: `${statelessRequestBlock(input.userPrompt)}${notes}\n\n${summary}`,
  };
}
