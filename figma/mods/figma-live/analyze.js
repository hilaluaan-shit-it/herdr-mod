// Design-system check of one Figma frame, from the REST /nodes response.
// Counts every color, spacing, radius, text and effect value in the frame
// as "bound" (a variable or a shared style) or "raw" (typed by hand).
// Instances count as components and are not looked into: their insides
// come from the component.

const hex = (c) => {
  if (!c) return "";
  const h = (v) => Math.round(v * 255).toString(16).padStart(2, "0");
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
};

export function analyze(entry) {
  const root = entry.document;
  const components = entry.components ?? {};
  const styles = entry.styles ?? {};
  const box0 = root.absoluteBoundingBox ?? { x: 0, y: 0, width: 1, height: 1 };
  const out = {
    bound: 0, raw: 0, libComps: 0, localComps: 0,
    issues: [],            // { node, id, what, box }
    styles: {},            // style id -> { name, type, remote, uses }
    comps: {},             // component id -> { name, remote, uses }
    variables: new Set(),  // bound variable ids
    frame: { name: root.name, width: box0.width, height: box0.height },
    // What the design actually uses, tokens or not (for creative work).
    colors: {}, fonts: {}, sizes: {}, gradients: 0, images: 0,
  };
  const count = (map, k, extra) => { const e = map[k] ??= { uses: 0, ...extra }; e.uses++; return e; };
  const rel = (n) => {
    const b = n.absoluteBoundingBox;
    return b ? { x: b.x - box0.x, y: b.y - box0.y, w: b.width, h: b.height } : null;
  };
  const useStyle = (id) => {
    const s = styles[id];
    if (!s) return;
    const k = out.styles[id] ??= { name: s.name, type: s.styleType, remote: !!s.remote, uses: 0 };
    k.uses++;
  };
  const noteVars = (bv) => {
    if (!bv) return;
    for (const v of Object.values(bv)) {
      for (const one of Array.isArray(v) ? v : [v]) if (one?.id) out.variables.add(one.id);
    }
  };
  const raw = (n, what) => { out.raw++; out.issues.push({ node: n.name, id: n.id, what, box: rel(n) }); };

  const paints = (n, key, styleKey) => {
    const list = (n[key] ?? []).filter((p) => p.visible !== false && (p.opacity ?? 1) > 0);
    if (!list.length) return;
    for (const p of list) {
      if (p.type === "SOLID") count(out.colors, hex(p.color));
      else if (p.type === "IMAGE") out.images++;
      else out.gradients++;
    }
    if (n.styles?.[styleKey]) { useStyle(n.styles[styleKey]); out.bound += list.length; return; }
    list.forEach((p, i) => {
      const byVar = p.boundVariables?.color || n.boundVariables?.[key]?.[i];
      if (byVar) { out.bound++; noteVars(p.boundVariables); }
      else if (p.type === "SOLID") raw(n, `${key === "fills" ? "fill" : "stroke"} ${hex(p.color)}`);
      else if (p.type !== "IMAGE") raw(n, `${key === "fills" ? "fill" : "stroke"} ${p.type.toLowerCase().replace("gradient_", "")} gradient`);
    });
  };

  const SPACING = [["itemSpacing", "gap"], ["paddingLeft", "padding-left"], ["paddingRight", "padding-right"], ["paddingTop", "padding-top"], ["paddingBottom", "padding-bottom"]];
  const RADII = ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"];

  const walk = (n, top) => {
    if (n.visible === false) return;
    noteVars(n.boundVariables);
    const bv = n.boundVariables ?? {};
    if (n.type === "INSTANCE") {
      const c = components[n.componentId];
      const remote = !!c?.remote;
      remote ? out.libComps++ : out.localComps++;
      const k = out.comps[n.componentId] ??= { name: c?.name ?? n.name, remote, uses: 0 };
      k.uses++;
      return;
    }
    paints(n, "fills", "fill");
    paints(n, "strokes", "stroke");
    if (n.layoutMode && n.layoutMode !== "NONE") {
      for (const [prop, label] of SPACING) {
        const v = n[prop] ?? 0;
        if (v <= 0) continue;
        if (prop === "itemSpacing" && n.primaryAxisAlignItems === "SPACE_BETWEEN") continue;
        bv[prop] ? out.bound++ : raw(n, `${label} ${v}`);
      }
    }
    const radius = n.cornerRadius ?? 0;
    if (radius > 0 && !top) {
      RADII.some((r) => bv[r]) || bv.cornerRadius ? out.bound++ : raw(n, `radius ${radius}`);
    }
    if (n.type === "TEXT" && n.style) {
      const f = count(out.fonts, n.style.fontFamily ?? "?", { weights: {} });
      f.weights[n.style.fontWeight ?? 400] = true;
      if (n.style.fontSize) count(out.sizes, String(Math.round(n.style.fontSize * 10) / 10));
    }
    if (n.type === "TEXT") {
      if (n.styles?.text) { useStyle(n.styles.text); out.bound++; }
      else if (bv.fontSize || bv.fontFamily || bv.lineHeight) out.bound++;
      else raw(n, `text ${n.style?.fontFamily ?? ""} ${n.style?.fontSize ?? ""}`.trim());
    }
    const fx = (n.effects ?? []).filter((e) => e.visible !== false);
    if (fx.length) {
      if (n.styles?.effect) { useStyle(n.styles.effect); out.bound++; }
      else if (fx.some((e) => e.boundVariables && Object.keys(e.boundVariables).length)) out.bound++;
      else raw(n, `effect ${fx[0].type.toLowerCase().replace("_", " ")}`);
    }
    for (const c of n.children ?? []) walk(c, false);
  };
  walk(root, true);

  const total = out.bound + out.raw;
  return {
    coverage: total ? Math.round((out.bound / total) * 100) : 100,
    bound: out.bound,
    raw: out.raw,
    libComps: out.libComps,
    localComps: out.localComps,
    variables: out.variables.size,
    issues: out.issues,
    styles: Object.values(out.styles).sort((a, b) => b.uses - a.uses),
    comps: Object.values(out.comps).sort((a, b) => b.uses - a.uses),
    frame: out.frame,
    palette: palette(out),
  };
}

// Colors, fonts and sizes in use, most used first, plus values so close they
// are probably meant to be the same (#ff5a1f and #ff5b20, 15 and 16 px).
function palette(out) {
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const colors = Object.entries(out.colors).map(([hex, e]) => ({ hex, uses: e.uses })).sort((a, b) => b.uses - a.uses);
  const fonts = Object.entries(out.fonts).map(([family, e]) => ({ family, uses: e.uses, weights: Object.keys(e.weights).map(Number).sort((a, b) => a - b) })).sort((a, b) => b.uses - a.uses);
  const sizes = Object.entries(out.sizes).map(([size, e]) => ({ size: Number(size), uses: e.uses })).sort((a, b) => b.size - a.size);
  const nearColors = [];
  for (let i = 0; i < colors.length; i++) for (let j = i + 1; j < colors.length; j++) {
    const [a, b] = [rgb(colors[i].hex), rgb(colors[j].hex)];
    const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    if (d > 0 && d < 14) nearColors.push([colors[i].hex, colors[j].hex]);
  }
  const nearSizes = [];
  for (let i = 0; i + 1 < sizes.length; i++) if (sizes[i].size - sizes[i + 1].size <= 1) nearSizes.push([sizes[i].size, sizes[i + 1].size]);
  return { colors, fonts, sizes, gradients: out.gradients, images: out.images, nearColors: nearColors.slice(0, 12), nearSizes };
}

// "https://www.figma.com/design/KEY/Name?node-id=12-34" -> { fileKey, nodeId }
export function parseLink(link) {
  const m = String(link ?? "").trim().match(/figma\.com\/(?:design|file|proto)\/([A-Za-z0-9]+)(?:\/branch\/([A-Za-z0-9]+))?[^?#]*(?:\?([^#]*))?/);
  if (!m) return null;
  const q = new URLSearchParams(m[3] ?? "");
  const node = q.get("node-id");
  return { fileKey: m[2] ?? m[1], nodeId: node ? node.replace(/-/g, ":") : null };
}
