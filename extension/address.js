const ipv4 = /^\d+\.\d+\.\d+\.\d+$/;
const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const searchOperator = /^(?:site|filetype|ext|inurl|intitle|intext|related|before|after):(?!\/\/)/i;

// A URL opens directly. Empty string means an ordinary search. Null means
// the input looks like an invalid or unsafe address: do not send it online.
export function addressForInput(text) {
  const input = text.trim();
  if (!input || searchOperator.test(input)) return '';

  const prefix = /^(?:https?:)?\/\//i.exec(input)?.[0];
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(input)?.[1];
  // A host followed by a port can also match the scheme grammar.
  if (!prefix && scheme && !scheme.includes('.') && !/^localhost$/i.test(scheme)) return null;
  if (!prefix && /^https?\s*:/i.test(input)) return null;
  if (/[\u0000-\u001f\u007f]/.test(input) || input.startsWith('\\\\')) return null;
  if (/\s/.test(input)) return prefix ? null : '';

  const rest = input.slice(prefix?.length || 0);
  const authority = rest.split(/[/?#]/,1)[0];
  if (authority.includes('@')) {
    // A plain email address is a search term, not an HTTP login.
    return !prefix && /^[^:@/?#]+@[^:@/?#]+$/.test(input) ? '' : null;
  }
  const rawHost = authority.replace(/:\d*$/, '');
  const local = /^localhost\.?(?:$|:|\\)/i.test(authority);
  const ipv6 = rawHost.startsWith('[') && rawHost.includes(':');
  if (!prefix && !local && !ipv6) {
    if (!/[.\u3002\uff0e\uff61]/.test(rawHost)) return '';
    // Local search operators, escaped dots and regex tokens are not hosts.
    if (/^[.!'^]|[()*+{}|$\[\]]|\\\./.test(rawHost)) return '';
  }
  if (!authority || authority.endsWith(':') || authority.includes('%') || input.includes('\\')) return null;

  const protocol = local || ipv6 || ipv4.test(rawHost) ? 'http:' : 'https:';
  let url;
  try {
    url = new URL(prefix && scheme ? input : protocol + '//' + rest);
  } catch { return null; }
  if (url.username || url.password || url.port === '0') return null;
  if (ipv6) return url.href;

  // URL canonicalizes internationalized names and also accepts legacy
  // integer, octal and abbreviated IPs. Allow only unambiguous IPv4.
  const host = url.hostname.replace(/\.$/, '');
  if (ipv4.test(host)) return host === rawHost ? url.href : null;
  const labels = host.split('.');
  if (host.length > 253 || !labels.every(label => hostLabel.test(label))) return null;
  if (!prefix && !local && (labels.length < 2 || labels.at(-1).length < 2)) return '';
  return url.href;
}
