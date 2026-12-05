export function belongsToRegion(outline, code) {
  return outline.cst.slice(0, 3).toLowerCase() === code.toLowerCase();
}

// Directory geometry is only for framing published constellation outlines.
export function outlineCamera(outlines, code) {
  const rad = Math.PI / 180;
  const vertices = outlines.filter(o => belongsToRegion(o, code)).flatMap(o => o.ra.map((ra, i) => {
    const d = o.dec[i] * rad, a = ra * rad;
    return [Math.cos(d) * Math.cos(a), Math.cos(d) * Math.sin(a), Math.sin(d)];
  }));
  if (!vertices.length) return null;
  const sum = [0, 0, 0];
  for (const v of vertices) for (let i = 0; i < 3; i++) sum[i] += v[i];
  const norm = Math.hypot(...sum);
  if (!norm) return null;
  const [x, y, z] = sum.map(n => n / norm);
  let radius = 0;
  for (const v of vertices) radius = Math.max(radius, Math.acos(Math.min(1, Math.max(-1, x * v[0] + y * v[1] + z * v[2]))) / rad);
  return { ra: (Math.atan2(y, x) / rad + 360) % 360, dec: Math.atan2(z, Math.hypot(x, y)) / rad, span: Math.min(359, Math.max(2, radius * 2.75)) };
}

export function directoryMatch(query, ...fields) {
  const fold = x => String(x ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return fold(fields.join(" ")).includes(fold(query.trim()));
}
