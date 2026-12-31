import {addressForInput} from './address.js';

export const suggestionOrigin = 'https://duckduckgo.com/*';
const endpoint = 'https://duckduckgo.com/ac/';
const maxBytes = 32 * 1024;

// Opt-in suggestions receive only a short plain query, never URLs, operators,
// file paths or obvious secrets. No identifiers or local results are appended.
function eligible(text) {
  const value = text.normalize('NFKC');
  return value.length >= 2 && value.length <= 128 &&
    !/[\p{Cc}\p{Cf}@.。｡:/\\?#=%<>]/u.test(value) &&
    !/(?:\d[ -]*){6}|[a-z0-9_-]{24,}|\b(?:password|passwd|token|bearer|secret|api[_ -]?key|otp)\b|密码|验证码|密钥/i.test(value) &&
    value.split(/\s+/).every(part => addressForInput(part) === '');
}

// Bound the decoded body even when Content-Length is missing or compressed.
async function readList(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let text = '', size = 0;
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > maxBytes) return [];
      text += decoder.decode(value,{stream:true});
    }
  } finally {
    await reader.cancel().catch(()=>{});
  }
}

const key = value => value.normalize('NFKC').toLowerCase().replace(/\s+/g,' ');
function phrases(data, query) {
  if (!Array.isArray(data)) return [];
  const list = Array.isArray(data[1]) ? data[1] : data;
  const seen = new Set([key(query)]), result = [];
  for (const entry of list) {
    const raw = typeof entry === 'string' ? entry : entry?.phrase;
    if (typeof raw !== 'string' || /[<>]/.test(raw)) continue;
    const clean = raw.replace(/[\p{Cc}\p{Cf}\s]+/gu,' ').trim();
    const phrase = Array.from(clean).slice(0,96).join('').trimEnd().toWellFormed();
    const id = key(phrase);
    if (!phrase || seen.has(id)) continue;
    seen.add(id);
    result.push(phrase);
    if (result.length === 5) break;
  }
  return result;
}

export async function fetchSuggestions(text, signal, api = globalThis.chrome) {
  try {
    if (typeof text !== 'string' || text.length > 128 || signal?.aborted) return [];
    const query = text.trim();
    if (!eligible(query)) return [];
    const allowed = await api.permissions.contains({origins:[suggestionOrigin]});
    if (!allowed || signal?.aborted) return [];
    const timeout = AbortSignal.timeout(2500);
    const stop = signal ? AbortSignal.any([signal,timeout]) : timeout;
    const response = await fetch(endpoint + '?q=' + encodeURIComponent(query) + '&type=list', {
      signal:stop, credentials:'omit', referrerPolicy:'no-referrer', redirect:'error', cache:'no-store'
    });
    if (!response.ok || response.redirected || stop.aborted) return [];
    const data = await readList(response);
    return stop.aborted ? [] : phrases(data,query);
  } catch {
    // Offline, denied, cancelled, timed out or invalid JSON: keep local results.
    return [];
  }
}
