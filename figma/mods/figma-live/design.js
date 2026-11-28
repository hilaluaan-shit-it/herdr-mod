// What a frame looks like, as text, so two versions can be diffed like files.
//
// The source is a get_design_context reply (React + Tailwind) that an agent already
// asked Figma for. Each element becomes lines "<layer> · <property> · <value>", in
// document order: fills, strokes, radius, spacing, effects and type. A value written
// `[var(--name,fallback)]` is shown by its variable name, others as written. Sizes and
// positions are left out: they change with every nudge and say little.

const unesc = (s) => s.replace(/\\(.)/g, "$1");
const PROPS = [
  [/^bg$/, "fill"], [/^border(-[trblxy])?$/, "stroke"], [/^rounded(-[a-z]+)?$/, "radius"],
  [/^(gap(-[xy])?|space-[xy])$/, "gap"], [/^p[trblxy]?$/, "padding"], [/^m[trblxy]?$/, "margin"],
  [/^shadow$/, "effect"], [/^(from|via|to)$/, "gradient"], [/^leading$/, "line height"],
  [/^tracking$/, "letter spacing"], [/^opacity$/, "opacity"], [/^(outline|ring|fill|stroke)$/, "stroke"],
];

export function designLines(code) {
  const lines = [];
  if (!code) return lines;
  for (const m of code.matchAll(/<([A-Za-z][\w.]*)\b([^<>]*?)\/?>/g)) {
    const [, tagName, attrs] = m;
    if (!attrs.includes("className")) continue;
    // Its layer name, else the component it's in (a root element has none of its own).
    const inFn = [...code.slice(0, m.index).matchAll(/function (?:Component)?(\w+)\(/g)].pop()?.[1];
    const layer = attrs.match(/data-name="([^"]+)"/)?.[1] ?? (/^[A-Z]/.test(tagName) ? tagName.replace(/^Component/, "") : null) ?? inFn ?? tagName;
    for (const c of attrs.matchAll(/(?:^|[\s:"'`{])(!?[a-z]+(?:-[a-z]+)?)-\[((?:[^\]\s]|\\\])+)\]/g)) {
      const prefix = c[1].replace(/^!/, ""), raw = c[2];
      const hint = raw.match(/^([a-z-]+):(?!\/)/)?.[1];
      const value = raw.replace(/^[a-z-]+:(?!\/)/, "");
      let prop = PROPS.find(([re]) => re.test(prefix))?.[1];
      if (prefix === "text") prop = hint === "length" || /^\d|px\)?$/.test(value.replace(/^var\([^,]+,/, "")) ? "font size" : "text color";
      if (prefix === "font") prop = hint === "family-name" || /'/.test(value) ? "font family" : "font weight";
      if (!prop || /^calc|^url|^\d+(\.\d+)?%$/.test(value)) continue;
      const name = value.includes("var(") ? value.match(/var\(--((?:\\.|[^,)\\])+)/)?.[1] : null;
      lines.push(`${layer} · ${prop} · ${name ? unesc(name) : unesc(value).replace(/_/g, " ")}`);
    }
    for (const c of attrs.matchAll(/(?:^|\s)(bg|text|border)-(white|black)(?=[\s"'`]|$)/g)) {
      lines.push(`${layer} · ${c[1] === "bg" ? "fill" : c[1] === "text" ? "text color" : "stroke"} · ${c[2]}`);
    }
  }
  return lines.slice(0, 3000);
}

// Line diff of two versions' lines, git style: hunks with 2 lines of context.
// Lines that match at the start and end are skipped first (most of a frame doesn't change),
// and only the middle gets the LCS; a middle too big for that is shown as replaced.
// Returns { add, del, rows: [{ kind: "@" | "+" | "-" | " ", number, text }] }.
export function diffLines(a = [], b = [], context = 2) {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf), bm = b.slice(pre, b.length - suf);
  const ops = [];
  for (let k = 0; k < pre; k++) ops.push([" ", k, k]);
  const n = am.length, m = bm.length;
  if (n * m <= 1000000) {
    const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = am[i] === bm[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && am[i] === bm[j]) { ops.push([" ", pre + i, pre + j]); i++; j++; }
      else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) { ops.push(["-", pre + i, pre + j]); i++; }
      else { ops.push(["+", pre + i, pre + j]); j++; }
    }
  } else {
    for (let i = 0; i < n; i++) ops.push(["-", pre + i, pre]);
    for (let j = 0; j < m; j++) ops.push(["+", pre + n, pre + j]);
  }
  for (let k = 0; k < suf; k++) ops.push([" ", a.length - suf + k, b.length - suf + k]);
  const near = new Uint8Array(ops.length);
  ops.forEach((o, k) => { if (o[0] !== " ") for (let x = Math.max(0, k - context); x <= Math.min(ops.length - 1, k + context); x++) near[x] = 1; });
  const rows = [];
  let add = 0, del = 0, open = false;
  ops.forEach(([kind, ai, bj], k) => {
    if (!near[k]) { open = false; return; }
    if (!open) { rows.push({ kind: "@", text: `@@ -${ai + 1} +${bj + 1} @@` }); open = true; }
    if (kind === "+") add++;
    if (kind === "-") del++;
    rows.push({ kind, number: kind === "-" ? ai + 1 : bj + 1, text: kind === "-" ? a[ai] : b[bj] });
  });
  return { add, del, rows: rows.slice(0, 2000) };
}
