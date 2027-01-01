export function createFormats(locale) {
  const tag = locale.locale || locale;
  const zh = tag.startsWith('zh');
  const number = new Intl.NumberFormat(tag).format;
  const money = new Intl.NumberFormat(zh ? 'en-US' : tag, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const day = new Intl.DateTimeFormat(tag, { month: 'short', day: 'numeric', timeZone: 'UTC' });

  function usd(value) {
    const n = Number(value);
    if (value == null || !Number.isFinite(n) || n < 0) return '—';
    return '$' + (n > 0 && n < 0.01 ? n.toFixed(4) : money.format(n));
  }

  function relative(ts, now = Date.now()) {
    const v = Number(ts);
    if (!Number.isFinite(v) || v <= 0) return '';
    const diff = Math.max(0, now - v);
    if (diff < 60_000) return zh ? '刚刚' : 'Just now';
    if (diff < 3_600_000) return Math.floor(diff / 60_000) + (zh ? ' 分钟前' : 'm ago');
    if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + (zh ? ' 小时前' : 'h ago');
    return Math.floor(diff / 86_400_000) + (zh ? ' 天前' : 'd ago');
  }

  function duration(ms) {
    const minutes = Number(ms) / 60_000;
    const min = zh ? ' 分' : ' min';
    if (!Number.isFinite(minutes) || minutes <= 0) return '0' + min;
    if (minutes < 1) return zh ? '不到 1 分' : '<1 min';
    const whole = Math.round(minutes);
    if (whole < 60) return whole + min;
    const hours = Math.floor(whole / 60);
    return hours + (zh ? ' 小时' : ' hr') + (whole % 60 && hours < 100 ? ' ' + whole % 60 + min : '');
  }

  // Service days are calendar dates, independent of the viewer's time zone.
  const calendarDay = iso => zh ? iso.slice(5) : day.format(Date.parse(iso));
  return { number, usd, relative, duration, calendarDay };
}
