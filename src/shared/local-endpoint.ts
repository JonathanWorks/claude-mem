/**
 * True for an endpoint on this machine or this network, where an
 * OpenAI-compatible server (Ollama, LM Studio, a bare vLLM) legitimately
 * accepts any bearer token or none.
 *
 * A remote endpoint is assumed to want a key. That is the safe default: being
 * told to set one is a clear, fixable message, whereas the alternative is a
 * provider that reports itself available and fails every observation with a
 * 401. A remote server that genuinely needs no auth still works — set
 * CLAUDE_MEM_OPENAI_COMPAT_API_KEY to any non-empty value.
 */
export function isLocalEndpointUrl(rawUrl: string): boolean {
  let host: string;
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  // URL() keeps IPv6 hosts in brackets.
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local')) return true;
  if (bare === '::1' || bare === '0.0.0.0' || bare === '::') return true;
  if (/^127\./.test(bare)) return true;
  if (/^10\./.test(bare)) return true;
  if (/^192\.168\./.test(bare)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(bare)) return true;
  return false;
}

/** Model-id prefix the fleet's router uses for a model served on local hardware. */
const LOCAL_MODEL_PREFIX = 'local/';

/**
 * True when the observer's model runs on local hardware, so an extra model call
 * costs a queue slot rather than money: the model id carries the `local/`
 * prefix (a router reached over a non-private address such as Tailscale), or
 * the base URL is a local endpoint.
 */
export function isLocalObserverBackend(model: string | undefined, baseUrl: string | undefined): boolean {
  if (model?.startsWith(LOCAL_MODEL_PREFIX)) return true;
  return baseUrl ? isLocalEndpointUrl(baseUrl) : false;
}
