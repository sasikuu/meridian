/* MERIDIAN front end: MapLibre basemap + deck.gl layers + ECharts, talking to the FastAPI backend. */
"use strict";

const $ = (id) => document.getElementById(id);
const COLORS = { amber: [255, 179, 71], cyan: [54, 214, 255], red: [255, 77, 109], green: [61, 220, 151] };
const state = { reporter: "India", hs4: "8507", year: 2023, ov: null, choke: null,
                simSupplier: null, cut: 0.5, time: 0, focusChoke: null };

// ---------- formatting ----------
const usd = (v) => v == null ? "—" : Math.abs(v) >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : `$${Math.round(v / 1e6).toLocaleString()}M`;
const pct = (v, d = 1) => v == null ? "—" : `${(v * 100).toFixed(d)}%`;
const api = (path, params = {}) =>
  fetch(`${path}?${new URLSearchParams(params)}`).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); });

function countUp(el, to, fmt, ms = 700) {
  const from = Number(el.dataset.v || 0);
  el.dataset.v = to;
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmt(from + (to - from) * e);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---------- map ----------
const map = new maplibregl.Map({
  container: "map",
  style: "https://basemaps.cartocdn.com/gl/dark-matter-nolabels-gl-style/style.json",
  center: [70, 22], zoom: 1.7, attributionControl: { compact: true }, renderWorldCopies: true,
});
const overlay = new deck.MapboxOverlay({ interleaved: false, layers: [], getTooltip: tooltip });
map.addControl(overlay);

// Curved path between two points (quadratic Bezier in lon/lat), crossing the date line the short way.
function curve(src, dst, n = 56) {
  let [x1, y1] = src; const [x2, y2] = dst;
  if (x1 - x2 > 180) x1 -= 360; else if (x2 - x1 > 180) x1 += 360;
  const mx = (x1 + x2) / 2, my = (y1 + y2) / 2, dx = x2 - x1, dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  let cx = mx - (dy / len) * len * 0.22, cy = my + (dx / len) * len * 0.22;
  if (cy < my) { cx = mx + (dy / len) * len * 0.22; cy = my - (dx / len) * len * 0.22; } // bow towards the pole
  const pts = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1), a = (1 - t) ** 2, b = 2 * (1 - t) * t, c = t ** 2;
    pts.push([a * x1 + b * cx + c * x2, Math.max(-80, Math.min(80, a * y1 + b * cy + c * y2))]);
  }
  return pts;
}

const LOOP = 1200, TRIP = 520;
function buildFlows() {
  const ov = state.ov; if (!ov) return [];
  const dst = [ov.importer.lon, ov.importer.lat];
  return ov.suppliers.filter((s) => s.lat != null && s.share > 0.001).map((s, i) => {
    const path = curve([s.lon, s.lat], dst);
    const off = (i * 97) % 120;
    return { ...s, rank: i, path, copies: [0, LOOP / 2].map((k) => path.map((_, j) => off + k + (j / (path.length - 1)) * TRIP)) };
  });
}

function flowColor(f, alpha = 255) {
  if (state.simSupplier === f.supplier) return [...COLORS.red, alpha];
  return [...(f.rank === 0 ? COLORS.amber : COLORS.cyan), alpha];
}
function flowWidth(f) {
  const w = 1.2 + 9 * Math.sqrt(f.share);
  return state.simSupplier === f.supplier ? Math.max(0.6, w * (1 - state.cut)) + 1 : w;
}
function chokeColor(c) {
  const v = c.change_vs_last_year;
  return v <= -0.3 ? COLORS.red : v <= -0.1 ? COLORS.amber : COLORS.green;
}

let flows = [];
function render() {
  const t = state.time, pulse = (Math.sin(t / 22) + 1) / 2;
  const trips = flows.flatMap((f) => f.copies.map((ts) => ({ f, ts })));
  const layers = [
    new deck.PathLayer({ id: "routes", data: flows, getPath: (f) => f.path, widthUnits: "pixels",
      getWidth: (f) => flowWidth(f) * 0.5, getColor: (f) => flowColor(f, 55), jointRounded: true, capRounded: true,
      updateTriggers: { getColor: [state.simSupplier], getWidth: [state.simSupplier, state.cut] } }),
    new deck.TripsLayer({ id: "flows", data: trips, getPath: (d) => d.f.path, getTimestamps: (d) => d.ts,
      getColor: (d) => flowColor(d.f), getWidth: (d) => flowWidth(d.f), widthUnits: "pixels",
      trailLength: 190, currentTime: t % LOOP, fadeTrail: true, capRounded: true, jointRounded: true,
      updateTriggers: { getColor: [state.simSupplier], getWidth: [state.simSupplier, state.cut] } }),
    new deck.ScatterplotLayer({ id: "suppliers", data: flows, pickable: true, getPosition: (f) => f.path[0],
      radiusUnits: "pixels", getRadius: (f) => 3 + 16 * Math.sqrt(f.share), stroked: true, lineWidthUnits: "pixels",
      getLineWidth: 1, getFillColor: (f) => flowColor(f, 70), getLineColor: (f) => flowColor(f, 230),
      updateTriggers: { getFillColor: [state.simSupplier], getLineColor: [state.simSupplier] } }),
    new deck.TextLayer({ id: "labels", data: flows.slice(0, 6), getPosition: (f) => f.path[0],
      getText: (f) => `${f.supplier.replace(", nes (Taiwan)", " (TW)").toUpperCase()}  ${(f.share * 100).toFixed(1)}%`,
      getSize: 11, getColor: (f) => flowColor(f, 235), fontFamily: "JetBrains Mono, monospace", fontWeight: 500,
      getPixelOffset: [0, -16], outlineWidth: 3, outlineColor: [4, 6, 10, 230], fontSettings: { sdf: true },
      characterSet: "auto", updateTriggers: { getColor: [state.simSupplier] } }),
  ];
  if (state.ov) {
    const imp = state.ov.importer;
    layers.push(
      new deck.ScatterplotLayer({ id: "importer-ring", data: [imp], getPosition: (d) => [d.lon, d.lat],
        radiusUnits: "pixels", getRadius: 10 + 14 * pulse, stroked: true, filled: false, lineWidthUnits: "pixels",
        getLineWidth: 1.5, getLineColor: [255, 255, 255, 200 * (1 - pulse)], updateTriggers: { getRadius: t, getLineColor: t } }),
      new deck.ScatterplotLayer({ id: "importer", data: [imp], getPosition: (d) => [d.lon, d.lat], radiusUnits: "pixels",
        getRadius: 6, getFillColor: [255, 255, 255, 255] }),
      new deck.TextLayer({ id: "importer-label", data: [imp], getPosition: (d) => [d.lon, d.lat],
        getText: (d) => d.name.toUpperCase(), getSize: 13, getColor: [255, 255, 255, 255], getPixelOffset: [0, 20],
        fontFamily: "Space Grotesk, sans-serif", fontWeight: 700, outlineWidth: 3, outlineColor: [4, 6, 10, 230],
        fontSettings: { sdf: true } }));
  }
  if (state.choke) {
    const st = state.choke.status;
    layers.push(
      new deck.ScatterplotLayer({ id: "choke-pulse", data: st.filter((c) => c.change_vs_last_year <= -0.3),
        getPosition: (c) => [c.lon, c.lat], radiusUnits: "pixels", getRadius: 8 + 16 * pulse, filled: false, stroked: true,
        lineWidthUnits: "pixels", getLineWidth: 1.5, getLineColor: (c) => [...chokeColor(c), 220 * (1 - pulse)],
        updateTriggers: { getRadius: t, getLineColor: t } }),
      new deck.ScatterplotLayer({ id: "chokepoints", data: st, pickable: true, getPosition: (c) => [c.lon, c.lat],
        radiusUnits: "pixels", getRadius: (c) => (state.focusChoke === c.chokepoint ? 9 : 6), filled: true, stroked: true,
        lineWidthUnits: "pixels", getLineWidth: 2, getFillColor: [4, 6, 10, 255], getLineColor: (c) => [...chokeColor(c), 255],
        updateTriggers: { getRadius: [state.focusChoke] } }),
      new deck.TextLayer({ id: "choke-labels", data: st, getPosition: (c) => [c.lon, c.lat],
        getText: (c) => `${c.chokepoint.toUpperCase()} ${c.change_vs_last_year >= 0 ? "+" : ""}${Math.round(c.change_vs_last_year * 100)}%`,
        getSize: 9.5, getColor: (c) => [...chokeColor(c), 220], getPixelOffset: [0, 15],
        fontFamily: "JetBrains Mono, monospace", outlineWidth: 3, outlineColor: [4, 6, 10, 230], fontSettings: { sdf: true },
        characterSet: "auto" }));
  }
  overlay.setProps({ layers });
}

function tooltip({ object, layer }) {
  if (!object || !layer) return null;
  if (layer.id === "suppliers") {
    return { html: `<b style="font-size:13px">${object.supplier}</b><br>
      <span style="color:#6f7c8f">Exports to ${state.reporter}</span> <b>${usd(object.value_usd)}</b><br>
      <span style="color:#6f7c8f">Share</span> <b>${pct(object.share)}</b>
      ${object.lpi ? `<br><span style="color:#6f7c8f">Logistics index</span> <b>${object.lpi.toFixed(1)}</b>` : ""}` };
  }
  if (layer.id === "chokepoints") {
    return { html: `<b style="font-size:13px">${object.chokepoint}</b><br>
      <span style="color:#6f7c8f">Ships / day (7-day avg)</span> <b>${object.transits_7d.toFixed(0)}</b><br>
      <span style="color:#6f7c8f">Same weeks last year</span> <b>${object.baseline_prev_year.toFixed(0)}</b><br>
      <span style="color:#6f7c8f">As of</span> ${object.as_of}` };
  }
  return null;
}

function animate() { state.time += 3.2; render(); requestAnimationFrame(animate); }

// ---------- charts ----------
const charts = {};
const chart = (id) => (charts[id] ||= echarts.init($(id), null, { renderer: "canvas" }));
window.addEventListener("resize", () => Object.values(charts).forEach((c) => c.resize()));
const axisStyle = { axisLine: { lineStyle: { color: "rgba(120,150,190,.25)" } }, axisLabel: { color: "#6f7c8f", fontFamily: "JetBrains Mono", fontSize: 10 },
  splitLine: { lineStyle: { color: "rgba(120,150,190,.08)" } } };

function drawGauge(hhi) {
  const color = hhi > 2500 ? "#ff4d6d" : hhi > 1500 ? "#ffb347" : "#3ddc97";
  chart("gauge").setOption({
    series: [{ type: "gauge", startAngle: 210, endAngle: -30, min: 0, max: 10000, radius: "100%", center: ["50%", "58%"],
      progress: { show: true, width: 8, itemStyle: { color, shadowColor: color, shadowBlur: 12 } },
      axisLine: { lineStyle: { width: 8, color: [[1, "rgba(255,255,255,.07)"]] } },
      axisTick: { show: false }, splitLine: { show: false }, axisLabel: { show: false }, pointer: { show: false },
      detail: { valueAnimation: true, offsetCenter: [0, "8%"], fontFamily: "JetBrains Mono", fontSize: 24, fontWeight: 700,
        color: "#dbe3ee", formatter: (v) => Math.round(v).toLocaleString() },
      data: [{ value: hhi }] }] });
}

function drawTrend(trend) {
  chart("trend").setOption({
    grid: { left: 34, right: 8, top: 10, bottom: 18 },
    xAxis: { type: "category", data: trend.map((d) => d.year), ...axisStyle, splitLine: { show: false } },
    yAxis: { type: "value", ...axisStyle, splitNumber: 2, axisLabel: { ...axisStyle.axisLabel, formatter: (v) => v >= 1000 ? `${v / 1000}k` : v } },
    tooltip: { trigger: "axis", backgroundColor: "rgba(6,9,14,.95)", borderColor: "rgba(120,150,190,.3)", textStyle: { color: "#dbe3ee", fontSize: 11 } },
    series: [{ type: "line", data: trend.map((d) => Math.round(d.hhi)), smooth: true, symbolSize: 5,
      lineStyle: { color: "#36d6ff", width: 2, shadowColor: "#36d6ff", shadowBlur: 10 }, itemStyle: { color: "#36d6ff" },
      areaStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: "rgba(54,214,255,.35)" }, { offset: 1, color: "rgba(54,214,255,0)" }]) },
      markLine: { silent: true, symbol: "none", lineStyle: { color: "rgba(255,77,109,.6)", type: "dashed" }, label: { show: false }, data: [{ yAxis: 2500 }] } }] });
}

function drawSimChart(shock) {
  const sup = state.ov.suppliers.slice(0, 6), other = state.ov.suppliers.slice(6).reduce((s, d) => s + d.value_usd, 0);
  const names = [...sup.map((d) => d.supplier.replace(", nes (Taiwan)", " (TW)")), "Others"];
  const before = [...sup.map((d) => d.value_usd), other];
  const after = before.map((v, i) => (sup[i] && sup[i].supplier === shock.supplier ? v - shock.lost_value : v));
  const palette = ["#ffb347", "#36d6ff", "#2fa3c7", "#24788f", "#1d5a6b", "#17414d", "#2a3240"];
  chart("sim-chart").setOption({
    title: { text: "IMPORTS BY SUPPLIER · BEFORE vs AFTER", textStyle: { color: "#6f7c8f", fontFamily: "JetBrains Mono", fontSize: 10, fontWeight: 400 } },
    grid: { left: 54, right: 10, top: 30, bottom: 24 },
    tooltip: { trigger: "item", backgroundColor: "rgba(6,9,14,.95)", borderColor: "rgba(120,150,190,.3)", textStyle: { color: "#dbe3ee", fontSize: 11 },
      formatter: (p) => `${p.seriesName}<br><b>${usd(p.value)}</b>` },
    xAxis: { type: "value", ...axisStyle, axisLabel: { ...axisStyle.axisLabel, formatter: (v) => usd(v).replace(".00", "") } },
    yAxis: { type: "category", data: ["After", "Before"], ...axisStyle, axisLabel: { ...axisStyle.axisLabel, color: "#dbe3ee", fontSize: 11 } },
    series: names.map((n, i) => ({ name: n, type: "bar", stack: "t", barWidth: 26,
      itemStyle: { color: sup[i] && sup[i].supplier === shock.supplier ? "#ff4d6d" : palette[i], borderColor: "#04060a", borderWidth: 1 },
      data: [after[i], before[i]] })),
    animationDurationUpdate: 500 }, true);
}

function drawSea() {
  const s = state.choke.series, palette = { "Suez Canal": "#ffb347", "Panama Canal": "#3ddc97", "Bab el-Mandeb Strait": "#ff4d6d",
    "Malacca Strait": "#36d6ff", "Strait of Hormuz": "#c77dff", "Cape of Good Hope": "#8ecae6" };
  chart("sea-chart").setOption({
    grid: { left: 40, right: 12, top: 34, bottom: 24 },
    legend: { top: 0, textStyle: { color: "#6f7c8f", fontSize: 10.5 }, icon: "rect", itemWidth: 12, itemHeight: 3 },
    tooltip: { trigger: "axis", backgroundColor: "rgba(6,9,14,.95)", borderColor: "rgba(120,150,190,.3)", textStyle: { color: "#dbe3ee", fontSize: 11 },
      valueFormatter: (v) => `${Math.round(v)} ships/day` },
    xAxis: { type: "time", ...axisStyle, splitLine: { show: false } },
    yAxis: { type: "value", ...axisStyle, name: "ships/day", nameTextStyle: { color: "#6f7c8f", fontSize: 10 } },
    series: Object.entries(s).map(([name, data]) => ({ name, type: "line", data, showSymbol: false, smooth: true,
      lineStyle: { width: state.focusChoke && state.focusChoke !== name ? 1 : 1.8, color: palette[name],
        opacity: state.focusChoke && state.focusChoke !== name ? 0.25 : 1 }, itemStyle: { color: palette[name] } })) }, true);
}

// ---------- UI rendering ----------
function renderControls(opt) {
  $("reporters").innerHTML = opt.reporters.map((r) => `<button data-r="${r}">${r.toUpperCase()}</button>`).join("");
  $("products").innerHTML = opt.commodities.map((c) => `<button data-h="${c.hs4}"><span class="code">${c.hs4}</span>${c.commodity}</button>`).join("");
  $("years").innerHTML = opt.years.map((y) => `<button data-y="${y}">'${String(y).slice(2)}</button>`).join("");
  $("reporters").onclick = (e) => { const b = e.target.closest("button"); if (b) { state.reporter = b.dataset.r; load(true); } };
  $("products").onclick = (e) => { const b = e.target.closest("button"); if (b) { state.hs4 = b.dataset.h; load(); } };
  $("years").onclick = (e) => { const b = e.target.closest("button"); if (b) { state.year = Number(b.dataset.y); load(); } };
  state.names = Object.fromEntries(opt.commodities.map((c) => [c.hs4, c.commodity]));
}

function markActive() {
  document.querySelectorAll("#reporters button").forEach((b) => b.classList.toggle("active", b.dataset.r === state.reporter));
  document.querySelectorAll("#products button").forEach((b) => b.classList.toggle("active", b.dataset.h === state.hs4));
  document.querySelectorAll("#years button").forEach((b) => b.classList.toggle("active", Number(b.dataset.y) === state.year));
}

function renderOverview() {
  const { kpis, suppliers, trend } = state.ov;
  $("eyebrow").textContent = `${state.reporter.toUpperCase()} · HS ${state.hs4} · ${state.year}`;
  $("title").textContent = `${state.names[state.hs4]}`;
  countUp($("k-value"), kpis.total_value, usd);
  countUp($("k-n"), kpis.n_suppliers, (v) => Math.round(v));
  $("k-top").textContent = kpis.top_supplier;
  $("k-topshare").textContent = pct(kpis.top_share);
  const b = $("hhi-badge");
  b.className = `badge ${kpis.hhi > 2500 ? "high" : kpis.hhi > 1500 ? "mid" : "low"}`;
  b.textContent = kpis.hhi > 2500 ? "Highly concentrated" : kpis.hhi > 1500 ? "Moderately concentrated" : "Diversified";
  drawGauge(kpis.hhi);
  drawTrend(trend);

  const max = suppliers[0]?.share || 1;
  $("bars").innerHTML = suppliers.slice(0, 7).map((s) => `
    <div class="bar" data-s="${s.supplier}"><div><div class="name"><span>${s.supplier}</span><span>${usd(s.value_usd)}</span></div>
    <div class="track"><div class="fill" data-w="${(s.share / max) * 100}"></div></div></div><div class="pct">${pct(s.share)}</div></div>`).join("");
  requestAnimationFrame(() => document.querySelectorAll(".bar .fill").forEach((f) => (f.style.width = `${f.dataset.w}%`)));
  $("bars").onclick = (e) => { const r = e.target.closest(".bar"); if (r) flyToSupplier(r.dataset.s); };

  // simulator chips
  if (!suppliers.some((s) => s.supplier === state.simSupplier)) state.simSupplier = suppliers[0]?.supplier;
  $("sim-suppliers").innerHTML = suppliers.slice(0, 10).map((s) =>
    `<button data-s="${s.supplier}">${s.supplier.replace(", nes (Taiwan)", " (TW)")}</button>`).join("");
  renderAlternatives();
}

function renderAlternatives() {
  const other = state.ov.alternatives[0]?.other_market || "the other market";
  $("alt-hint").textContent = `Countries that already sell ${state.names[state.hs4].toLowerCase()} to ${other} but supply under 5% of ` +
    `${state.reporter}'s imports. They have proven export capacity, so they're a starting point for sourcing. Click a row to locate it.`;
  const rows = state.ov.alternatives, max = Math.max(...rows.map((r) => r.value_to_other_market), 1);
  $("alt-table").innerHTML = `<thead><tr><th>COUNTRY</th><th class="num">SALES TO ${other.toUpperCase()}</th><th class="num">SHARE THERE</th>
    <th class="num">SHARE OF ${state.reporter.toUpperCase()}</th><th class="num">LOGISTICS INDEX</th></tr></thead><tbody>` +
    rows.map((r) => `<tr data-iso="${r.iso3}"><td>${r.supplier}</td>
      <td class="num"><span class="minibar" style="width:${(r.value_to_other_market / max) * 80}px"></span>${usd(r.value_to_other_market)}</td>
      <td class="num">${pct(r.share_of_other_market)}</td><td class="num">${pct(r.current_share_here, 2)}</td>
      <td class="num">${r.lpi ? `<span class="lpi ${r.lpi >= 3.8 ? "good" : ""}">${r.lpi.toFixed(1)}</span>` : "—"}</td></tr>`).join("") +
    (rows.length ? "" : `<tr><td colspan="5" style="color:#6f7c8f">No candidates for this product and year.</td></tr>`) + "</tbody>";
}

async function simulate() {
  document.querySelectorAll("#sim-suppliers button").forEach((b) => b.classList.toggle("active", b.dataset.s === state.simSupplier));
  $("cut-label").textContent = `${Math.round(state.cut * 100)}%`;
  $("cut").style.setProperty("--p", `${state.cut * 100}%`);
  if (!state.simSupplier) return;
  const s = await api("/api/simulate", { reporter: state.reporter, hs4: state.hs4, year: state.year, supplier: state.simSupplier, cut: state.cut });
  countUp($("s-lost"), s.lost_value, usd, 400);
  countUp($("s-share"), s.lost_share, (v) => pct(v), 400);
  $("s-grow").textContent = s.replacement_needed_from_top_alt ? `${s.replacement_needed_from_top_alt.toFixed(1)}×` : "—";
  $("s-hhi").innerHTML = `${Math.round(s.hhi_before).toLocaleString()} <span style="color:#6f7c8f">→</span> ${Math.round(s.hhi_after_replaced).toLocaleString()}`;
  drawSimChart(s);
}

async function renderAlerts() {
  const rows = await api("/api/alerts", { reporter: state.reporter });
  $("alerts").innerHTML = rows.map((r) => `<div class="alert ${r.yoy_change > 0 ? "up" : "down"}">
    <div class="chg">${r.yoy_change > 0 ? "▲ +" : "▼ "}${Math.round(r.yoy_change * 100)}%</div>
    <div class="who">${r.supplier} → ${r.reporter}</div>
    <div class="meta">${r.commodity.toUpperCase()} · ${r.prev_year}→${r.year}<br>${usd(r.prev_value)} → ${usd(r.value_usd)}</div></div>`).join("");
  return rows;
}

function renderSea() {
  const st = state.choke.status;
  $("sea-cards").innerHTML = st.map((c) => `<div class="sea-card ${c.change_vs_last_year <= -0.3 ? "bad" : ""}" data-c="${c.chokepoint}">
    <div class="nm">${c.chokepoint}</div><div class="vv">${c.transits_7d.toFixed(0)}<span style="font-size:11px;color:#6f7c8f"> ships/day</span></div>
    <div class="dd" style="color:rgb(${chokeColor(c)})">${c.change_vs_last_year >= 0 ? "▲ +" : "▼ "}${Math.round(c.change_vs_last_year * 100)}% vs last year</div></div>`).join("");
  $("sea-cards").onclick = (e) => {
    const c = e.target.closest(".sea-card"); if (!c) return;
    const p = st.find((x) => x.chokepoint === c.dataset.c);
    state.focusChoke = state.focusChoke === p.chokepoint ? null : p.chokepoint;
    drawSea();
    if (state.focusChoke) map.flyTo({ center: [p.lon, p.lat], zoom: 3.6, speed: 0.9 });
  };
}

function renderTicker(alerts) {
  const items = [
    ...state.choke.status.map((c) => `<span>${c.chokepoint.toUpperCase()} <b>${c.transits_7d.toFixed(0)}/day</b> <span class="${c.change_vs_last_year > 0.02 ? "up" : c.change_vs_last_year < -0.02 ? "down" : "flat"}">${c.change_vs_last_year >= 0 ? "▲" : "▼"}${Math.abs(Math.round(c.change_vs_last_year * 100))}%</span></span>`),
    ...alerts.slice(0, 8).map((a) => `<span>${a.supplier.toUpperCase()}→${a.reporter.toUpperCase()} ${a.commodity.toUpperCase()} <b>${a.year}</b> <span class="${a.yoy_change > 0 ? "up" : "down"}">${a.yoy_change > 0 ? "▲" : "▼"}${Math.abs(Math.round(a.yoy_change * 100))}%</span></span>`),
  ].join("");
  $("ticker").innerHTML = items + items; // duplicated for a seamless loop
}

function renderQuality(q) {
  $("checks").innerHTML = q.map((c) => `<div class="check"><span class="${c.failing_rows === 0 ? "ok" : "bad"}">${c.failing_rows === 0 ? "PASS" : "FAIL"}</span>
    ${c.check_name}${c.failing_rows ? ` (${c.failing_rows})` : ""}</div>`).join("");
}

function flyToSupplier(name) {
  const f = flows.find((x) => x.supplier === name);
  if (f) map.flyTo({ center: f.path[0], zoom: 3, speed: 0.9 });
}

// ---------- data loading ----------
async function load(recenter = false) {
  markActive();
  state.ov = await api("/api/overview", { reporter: state.reporter, hs4: state.hs4, year: state.year });
  flows = buildFlows();
  renderOverview();
  simulate();
  if (recenter) map.flyTo({ center: [state.ov.importer.lon + 15, 22], zoom: 1.7, speed: 0.8 });
  if (state.alertsFor !== state.reporter) { state.alertsFor = state.reporter; renderTicker(await renderAlerts()); }
}

async function init() {
  const [opt, choke, quality] = await Promise.all([api("/api/options"), api("/api/chokepoints"), api("/api/quality")]);
  state.choke = choke;
  renderControls(opt);
  renderSea();
  renderQuality(quality);
  await load(true);
  $("loader").classList.add("hide");
  animate();

  $("sim-suppliers").onclick = (e) => { const b = e.target.closest("button"); if (b) { state.simSupplier = b.dataset.s; simulate(); } };
  $("cut").oninput = (e) => { state.cut = Number(e.target.value) / 100; simulate(); };
  $("tabs").onclick = (e) => {
    const b = e.target.closest("button[data-tab]"); if (!b) return;
    $("dock").classList.remove("collapsed");
    document.querySelectorAll("#tabs button[data-tab]").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll(".tab-body").forEach((x) => x.classList.toggle("active", x.dataset.body === b.dataset.tab));
    if (b.dataset.tab === "sea") requestAnimationFrame(drawSea);
    requestAnimationFrame(() => Object.values(charts).forEach((c) => c.resize()));
  };
  $("collapse").onclick = () => $("dock").classList.toggle("collapsed");
  $("alt-table").onclick = (e) => {
    const r = e.target.closest("tr[data-iso]"); if (!r) return;
    const s = state.ov.alternatives.find((a) => a.iso3 === r.dataset.iso);
    if (s && s.lat != null) map.flyTo({ center: [s.lon, s.lat], zoom: 3.2, speed: 0.9 });
  };
  setInterval(() => { $("clock").textContent = new Date().toISOString().slice(11, 19) + " UTC"; }, 1000);
}

map.on("load", () => init().catch((err) => {
  $("loader").innerHTML = `<div style="color:#ff4d6d">FAILED TO LOAD DATA · ${err.message}<br><small>Is the API running?</small></div>`;
}));
