// Extract a CLI banner's SemVer. Build metadata has no effect on precedence.
export function parseSemver(banner) {
  if (typeof banner !== 'string') return null;
  const match = /(?:^|[\s(=:])v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\w-]+(?:\.[\w-]+)*)?)(?:\+[\w.-]+)?(?=$|[\s),])/i.exec(banner);
  return match?.[1] ?? null;
}

export function compareSemver(left, right) {
  const a = parseSemver(left), b = parseSemver(right);
  if (!a || !b) return null;
  const parts = v => v.replace('-', '.').split('.');
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    // A release outranks its prereleases. Within a prerelease, extra fields rank higher.
    if (x[i] === undefined) return i === 3 ? 1 : -1;
    if (y[i] === undefined) return i === 3 ? -1 : 1;
    const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i]);
    if (xn !== yn) return xn ? -1 : 1;
    if (xn && x[i].length !== y[i].length) return x[i].length > y[i].length ? 1 : -1;
    return x[i] > y[i] ? 1 : -1;
  }
  return 0;
}

export function meetsMinVersion(version, minimum) {
  // Unversioned wrappers retain the existing execution path.
  return compareSemver(version, minimum) !== -1;
}
