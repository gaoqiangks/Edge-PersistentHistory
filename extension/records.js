// Pure parsing and record construction, also exercised in tests/records.test.mjs.
export const hex = bytes => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
export const newProfile = () => hex(crypto.getRandomValues(new Uint8Array(16)));

export function normalizeSettings(input, old) {
  if (typeof input.enabled !== 'boolean') throw new Error('请选择是否启用归档。');
  const deletion = {};
  for (const key of ['syncDeleteBookmarks','syncDeleteHistory','syncMergeHistory','syncRepeatHistory']) {
    if (Object.hasOwn(input,key) && typeof input[key] !== 'boolean') throw new Error('同步删除选项无效。');
    deletion[key] = input[key] ?? (old[key] === true);
  }
  const deviceName = String(input.deviceName ?? old.deviceName).trim();
  if (deviceName.length > 48 || /[<>:"/\\|?*\u0000-\u001f\u007f]|\.$/.test(deviceName))
    throw new Error('请使用不超过 48 个字符、不含路径符号的设备名。');
  const backupDays = input.backupDays ?? old.backupDays;
  if (![0, 7, 30].includes(backupDays)) throw new Error('备份周期无效。');
  const repeatSeconds = input.repeatSeconds ?? old.repeatSeconds ?? 0;
  if (!Number.isSafeInteger(repeatSeconds) || repeatSeconds < 0 || repeatSeconds > 8640000000000) {
    throw new Error('重复访问间隔应为非负整数秒。');
  }
  // Enabling this preference must not merge historical visits on a rescan.
  const repeatSince = repeatSeconds === old.repeatSeconds ? old.repeatSince : Date.now();
  const previousStart = old.syncRepeatHistory === true && old.repeatSyncSince;
  const repeatSyncSince = deletion.syncRepeatHistory ? previousStart || Date.now() : 0;
  const domains = String(input.exclude ?? old.exclude).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (domains.length > 100) throw new Error('排除列表最多支持 100 个域名。');
  const normalized = domains.map(domain => {
    try {
      if (/[\\/:*?#@%\s]/.test(domain)) throw new Error();
      const host = new URL('https://' + domain).hostname.replace(/\.$/, '');
      if (!host || host.length > 253 ||
          !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)))
        throw new Error();
      return host;
    } catch {
      throw new Error('请输入域名，例如 example.org，不含协议和路径。请检查 ' + domain.slice(0, 64));
    }
  });
  return {
    ...old, ...deletion, configured: true, enabled: input.enabled, deviceName, backupDays,
    repeatSeconds, repeatSince: repeatSeconds ? repeatSince : 0, repeatSyncSince,
    exclude: [...new Set(normalized)].join('\n'), profile: old.profile || newProfile()
  };
}

export function allowUrl(url, exclude) {
  if (typeof url !== 'string' || !url) return false;
  // Edge can report the browser alias instead of the extension page URL.
  if (/^(?:edge|chrome):\/\/(?:newtab|new-tab-page)(?:[/?#]|$)/i.test(url) ||
      url === 'chrome-search://local-ntp/local-ntp.html') return false;
  if (!exclude) return true;
  try {
    const host = new URL(url).hostname.replace(/\.$/, '');
    return !exclude.split('\n').some(d => d && (host === d || host.endsWith('.' + d)));
  } catch {
    return false;
  }
}

export async function record(item, visit, prefs) {
  const time = Math.trunc(visit.visitTime);
  const visitId = String(visit.visitId || '');
  if (!Number.isSafeInteger(time) || time <= 0) throw new Error('访问时间无效。');
  if (item.url.length > 65536) throw new Error('有网址超过 65536 个字符，无法归档。');
  // Labels and titles can change. The identity of a visit must stay stable.
  const key = JSON.stringify([prefs.profile, visitId, time, item.url]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return {
    id: hex(new Uint8Array(digest)), time, title: String(item.title || '').replace(/\0/g, '').slice(0, 16384).toWellFormed(),
    url: item.url, visitId, profile: prefs.profile, device: prefs.deviceName,
    transition: String(visit.transition || 'unknown').slice(0, 128),
    isLocal: visit.isLocal !== false
  };
}

// Use overlapping boundary milliseconds. The host deduplicates by stable visit ID.
export function newScan(from, until = Date.now()) {
  return { from, until, progress: 0, skipped: 0, stack: [[from, until + 1, 256]] };
}

export function splitWindow([lo, hi, limit]) {
  if (hi - lo <= 1) {
    if (limit >= 131072) throw new Error('同一毫秒的历史记录过多，请检查浏览器历史。');
    return [[lo, hi, limit * 2]];
  }
  const mid = Math.floor((lo + hi) / 2);
  return [[lo, mid, 256], [mid, hi, 256]];
}

export function selectBatch(rows) {
  // Bound the native message even when URLs contain many escaped characters.
  const result = [];
  let size = 0;
  for (const row of rows) {
    const bytes = JSON.stringify(row).length * 3;
    if (size + bytes > 6 * 1024 * 1024 && result.length) break;
    result.push(row);
    size += bytes;
  }
  return result;
}
