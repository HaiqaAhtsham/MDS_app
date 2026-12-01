"use strict";

// ------------------------------------------------------------ helpers

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

async function api(path, opts = {}) {
  const init = { ...opts, headers: { ...(opts.headers || {}) } };
  if (opts.json !== undefined) {
    init.body = JSON.stringify(opts.json);
    init.headers["Content-Type"] = "application/json";
  }
  const res = await fetch(path, init);
  if (res.status === 401) {
    location.href = "/login";
    throw new Error("Not signed in");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = Array.isArray(data.detail) ? data.detail.map((d) => d.msg).join("; ") : data.detail;
    throw new Error(detail || `Request failed (${res.status})`);
  }
  return data;
}

let toastTimer;
function toast(msg, isError = false) {
  let el = $(".toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.toggle("error", isError);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 4500);
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtM = (m) => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`);
const fmtDate = (t) => new Date(t * 1000).toLocaleString();

function fmtCountdown(sec) {
  if (sec <= 0) return "expired";
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m ${String(s).padStart(2, "0")}s`;
}

function haversine(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad, dLng = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ------------------------------------------------------------ state

const state = {
  me: null,
  tracking: null,
  markers: [],
  serverOffset: 0, // server clock minus local clock, seconds
  settings: null,
  pick: null, // "start" | "end" | "marker"
  config: null,
  gpsWatch: null,
  sim: null,
  chatHistory: [],
};

// ------------------------------------------------------------ navigation

function show(view) {
  $$(".view").forEach((v) => v.classList.toggle("hidden", v.id !== `view-${view}`));
  $$(".rail button").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  if (view === "dashboard") setTimeout(() => map.invalidateSize(), 50);
  if (view === "detect") { loadReference(); loadJobs(); }
  if (view === "users") loadUsers();
  if (view === "docs") loadDocs();
  if (view === "routes") loadRoutes();
  if (view === "mines") { loadMines(); loadComparisons(); }
}
$$(".rail button").forEach((b) => b.addEventListener("click", () => show(b.dataset.view)));
$$("[data-goto]").forEach((b) => b.addEventListener("click", () => show(b.dataset.goto)));

$("#logout").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST" }).catch(() => {});
  location.href = "/login";
});

// ------------------------------------------------------------ map

const map = L.map("map", { zoomControl: false, attributionControl: true }).setView([30.3753, 69.3451], 6);
L.control.zoom({ position: "topright" }).addTo(map);
$(".leaflet-top.leaflet-right").style.marginTop = "56px";

L.control.scale({ position: "bottomleft", metric: true, imperial: false, maxWidth: 160 }).addTo(map);

let baseLayer = null;

function setTiles(cfg) {
  if (!cfg.tile_url) {
    toast("No map tiles are installed. Put an .mbtiles file in tiles/ (see README).", true);
    return;
  }
  baseLayer = L.tileLayer(cfg.tile_url, {
    maxZoom: Math.max(21, cfg.tile_max_zoom),
    maxNativeZoom: cfg.tile_max_zoom,
    attribution: cfg.tiles === "online" ? "Imagery © Esri, Maxar, Earthstar Geographics" : "Offline tiles",
  }).addTo(map);
  if (cfg.tiles !== "online") return;
  // Esri's imagery is deeper in some places than others. Past the deepest
  // level a spot has, tiles come back blank ("Map data not yet available")
  // or fail. Stop at the deepest real level and enlarge it instead.
  baseLayer.on("tileerror", (e) => {
    const z = e.coords.z;
    if (z > 13 && z <= baseLayer.options.maxNativeZoom) setImageryDepth(z - 1);
  });
  map.on("moveend", () => { clearTimeout(depthTimer); depthTimer = setTimeout(fitImageryDepth, 250); });
  fitImageryDepth();
}

let depthTimer = null;
const depthCache = new Map();

function setImageryDepth(z) {
  if (!baseLayer || baseLayer.options.maxNativeZoom === z) return;
  baseLayer.options.maxNativeZoom = z;
  baseLayer.redraw();
}

async function hasImagery(z, x, y) {
  const key = `${z}/${y}/${x}`;
  if (!depthCache.has(key)) {
    depthCache.set(key, fetch(`${state.config.tilemap_url}/${key}/1/1`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => (j && Array.isArray(j.data) ? j.data[0] === 1 : null))
      .catch(() => null));
  }
  return depthCache.get(key);
}

async function fitImageryDepth() {
  const cfg = state.config;
  if (!baseLayer || !cfg?.tilemap_url) return;
  const top = cfg.tile_max_zoom, z = Math.min(Math.round(map.getZoom()), top);
  if (z <= 15) return setImageryDepth(top);
  const c = map.getCenter();
  for (let zz = z; zz >= 13; zz--) {
    const p = map.project(c, zz).divideBy(256).floor();
    const ok = await hasImagery(zz, p.x, p.y);
    if (ok === null) return; // tilemap unreachable: rely on tileerror
    if (ok) return setImageryDepth(zz === z ? top : zz);
  }
}

const layers = {
  approach: L.layerGroup().addTo(map),
  strip: L.layerGroup().addTo(map),
  vehicle: L.layerGroup().addTo(map),
  objects: L.layerGroup().addTo(map),
  field: L.layerGroup().addTo(map),
};

const vehicleIcon = L.divIcon({ className: "veh-icon", html: '<div class="dot"></div><div class="tag">MDS</div>', iconSize: [38, 38], iconAnchor: [19, 19] });
const startIcon = L.divIcon({ className: "", html: '<div class="pt-icon"></div>', iconSize: [18, 18], iconAnchor: [9, 9] });
const endIcon = L.divIcon({ className: "", html: '<div class="pt-icon end"></div>', iconSize: [18, 18], iconAnchor: [9, 9] });
let centredOnce = false;

$("#route-filter").addEventListener("change", (e) => {
  const v = e.target.value;
  const want = { all: ["approach", "strip"], approach: ["approach"], strip: ["strip"], none: [] }[v];
  for (const k of ["approach", "strip"]) {
    if (want.includes(k)) layers[k].addTo(map); else map.removeLayer(layers[k]);
  }
});

// Search box: "lat, lng" (works offline).
$("#search").addEventListener("submit", (e) => {
  e.preventDefault();
  const p = parseLatLng(...$("#search-q").value.split(","));
  if (typeof p === "string") return toast(`Enter "lat, lng", e.g. 33.6844, 73.0479. ${p}`, true);
  map.setView(p, 17);
});

// Returns [lat, lng] or an error message.
function parseLatLng(latS = "", lngS = "") {
  latS = String(latS).trim(); lngS = String(lngS).trim();
  const num = /^-?\d+(\.\d+)?$/;
  if (!num.test(latS) || !num.test(lngS)) return "Latitude and longitude must be decimal degrees, e.g. 33.684422 and 73.047882";
  const lat = +latS, lng = +lngS;
  if (lat < -90 || lat > 90) return "Latitude must be between -90 and 90";
  if (lng < -180 || lng > 180) return "Longitude must be between -180 and 180";
  return [lat, lng];
}

const fmtLL = (p) => (p ? `${p[0].toFixed(6)}, ${p[1].toFixed(6)}` : "–");

// ------------------------------------------------------------ mission: points

function setPick(mode) {
  state.pick = state.pick === mode ? null : mode;
  const hint = {
    start: "Click the map to place the START point",
    end: "Click the map to place the END point",
    direction: "Click anywhere in the direction the minefield runs (only the direction is used)",
    marker: "Click the map to place the marker",
  }[state.pick];
  $("#map-hint").textContent = hint || "";
  $("#map-hint").classList.toggle("hidden", !hint);
  // While picking, markers, lines and the marked area must not catch the click.
  map.getContainer().classList.toggle("picking", !!state.pick);
}
$("#btn-mark").addEventListener("click", () => openMarkerDialog());
$("#btn-set-start").addEventListener("click", () => openPointDialog("start"));
$("#btn-set-end").addEventListener("click", () => openPointDialog("end"));
$("#btn-params").addEventListener("click", () => openParamsDialog());

map.on("click", async (e) => {
  if (!state.pick) return;
  const mode = state.pick;
  setPick(null);
  const p = [e.latlng.lat, e.latlng.lng];
  if (mode === "marker") return openMarkerDialog(p);
  if (mode === "direction") return saveEndDirection({ toward_lat: p[0], toward_lng: p[1] });
  await savePoint(mode, p[0], p[1]);
});

async function savePoint(which, lat, lng) {
  try {
    renderTracking(await api("/api/tracking/point", { method: "POST", json: { which, lat, lng } }));
    resetNavRoute();
    map.panTo([lat, lng]);
    if (which === "start" && !state.tracking.params) openParamsDialog();
    else if (which === "start" && !state.tracking.end) toast("Start point set. Now set the end point.");
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

const pointDlg = $("#point-dialog");
let pointWhich = "start";
let endMode = "frontage";

function setEndMode(mode) {
  endMode = mode;
  $$("#pt-modes [data-mode]").forEach((b) => b.classList.toggle("on", b.dataset.mode === mode));
  const byFrontage = pointWhich === "end" && mode === "frontage";
  $("#pt-dir").classList.toggle("hidden", !byFrontage);
  $("#pt-ll").classList.toggle("hidden", byFrontage);
  $("#pt-pick").textContent = byFrontage ? "Pick direction on map" : "Pick on map";
}
$$("#pt-modes [data-mode]").forEach((b) => b.addEventListener("click", () => setEndMode(b.dataset.mode)));

function openPointDialog(which) {
  pointWhich = which;
  const t = state.tracking || {};
  $("#pt-title").textContent = which === "start" ? "Start point" : "End point";
  $("#pt-error").classList.add("hidden");
  $("#pt-modes").classList.toggle("hidden", which !== "end");
  const cur = t[which];
  $("#pt-lat").value = cur ? cur[0].toFixed(6) : "";
  $("#pt-lng").value = cur ? cur[1].toFixed(6) : "";
  if (which === "end") {
    const f = t.params?.frontage_m;
    $("#pt-dir-note").innerHTML = f
      ? `The end point is placed exactly <b>${f} m</b> (the chart frontage) from the start point, in the direction you give.`
      : '<span class="warn">Choose the minefield parameters first: the frontage comes from them.</span>';
    $("#pt-bearing").value = t.strip_bearing ?? "";
    setEndMode(t.end_mode === "manual" ? "latlng" : "frontage");
  } else {
    setEndMode("latlng");
  }
  pointDlg.showModal();
}

function showError(id, msg) {
  $(id).textContent = msg;
  $(id).classList.remove("hidden");
}

$("#pt-cancel").addEventListener("click", () => pointDlg.close());
$("#pt-pick").addEventListener("click", () => {
  if (pointWhich === "end" && endMode === "frontage") {
    if (!state.tracking?.start) return showError("#pt-error", "Set the start point first");
    if (!state.tracking?.params) return showError("#pt-error", "Choose the minefield parameters first");
    pointDlg.close();
    return setPick("direction");
  }
  pointDlg.close();
  setPick(pointWhich);
});

async function saveEndDirection(body) {
  try {
    renderTracking(await api("/api/tracking/end-direction", { method: "POST", json: body }));
    resetNavRoute();
    const t = state.tracking;
    map.fitBounds([t.start, t.end], { padding: [60, 60], maxZoom: 17 });
    toast(`End point set ${fmtM(t.strip_length_m)} from the start, bearing ${t.strip_bearing}°`);
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

$("#pt-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (pointWhich === "end" && endMode === "frontage") {
    const v = $("#pt-bearing").value.trim();
    if (v === "" || !(+v >= 0 && +v <= 360)) return showError("#pt-error", "Enter a bearing between 0 and 360°, or pick the direction on the map");
    if (await saveEndDirection({ bearing_deg: +v })) pointDlg.close();
    return;
  }
  const p = parseLatLng($("#pt-lat").value, $("#pt-lng").value);
  if (typeof p === "string") return showError("#pt-error", p);
  pointDlg.close();
  await savePoint(pointWhich, p[0], p[1]);
});

// Snap a hand-typed end point to the frontage, keeping its direction.
$("#frontage-warn").addEventListener("click", (e) => {
  if (e.target.closest("button")) saveEndDirection({ bearing_deg: state.tracking.strip_bearing });
});

// ------------------------------------------------------------ markers: add dialog

const markerDlg = $("#marker-dialog");

function openMarkerDialog(p) {
  $("#mk-error").classList.add("hidden");
  if (p) {
    $("#mk-lat").value = p[0].toFixed(6);
    $("#mk-lng").value = p[1].toFixed(6);
  } else {
    $("#mk-lat").value = $("#mk-lng").value = "";
  }
  markerDlg.showModal();
}

$("#mk-cancel").addEventListener("click", () => markerDlg.close());
$("#mk-pick").addEventListener("click", () => { markerDlg.close(); setPick("marker"); });

$("#mk-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const p = parseLatLng($("#mk-lat").value, $("#mk-lng").value);
  if (typeof p === "string") return showError("#mk-error", p);
  const kind = $('input[name="mk-kind"]:checked').value;
  try {
    await api("/api/markers", { method: "POST", json: { lat: p[0], lng: p[1], kind } });
    markerDlg.close();
    toast(`${kind} marker added`);
    loadMarkers();
  } catch (err) { showError("#mk-error", err.message); }
});

// ------------------------------------------------------------ mission: mine parameters

const paramsDlg = $("#params-dialog");
let densityTable = null;

async function openParamsDialog() {
  densityTable = densityTable || await api("/api/density");
  const p = state.tracking?.params;
  $("#pm-type-" + (p?.mine_type || "at")).checked = true;
  $("#pm-gap").innerHTML = densityTable.time_gaps.map((g) => `<option value="${g}">${g} s</option>`).join("");
  if (p) $("#pm-gap").value = String(p.time_gap_s);
  fillDensityOptions(p);
  paramsDlg.showModal();
  calcParams();
}

function fillDensityOptions(p) {
  const mixed = $("#pm-type-mixed").checked;
  const atm = mixed ? densityTable.mixed.map((x) => x.atm) : densityTable.anti_tank;
  $("#pm-atm-label").textContent = "ATM density";
  $("#pm-atm").innerHTML = atm.map((v) => `<option value="${v}">${v}</option>`).join("");
  if (p && p.mine_type === (mixed ? "mixed" : "at")) $("#pm-atm").value = String(p.atm);
  $("#pm-apm-field").classList.toggle("hidden", !mixed);
  fillApm();
}

// The chart pairs each ATM density with exactly one APM density.
function fillApm() {
  const pair = densityTable.mixed.find((x) => String(x.atm) === $("#pm-atm").value);
  $("#pm-apm").innerHTML = pair ? `<option value="${pair.apm}">${pair.apm}</option>` : "";
}

$$('input[name="pm-type"]').forEach((r) => r.addEventListener("change", () => { fillDensityOptions(null); calcParams(); }));
$("#pm-atm").addEventListener("change", () => { fillApm(); calcParams(); });
$("#pm-gap").addEventListener("change", calcParams);
$("#pm-cancel").addEventListener("click", () => paramsDlg.close());

function paramsBody() {
  const mixed = $("#pm-type-mixed").checked;
  return {
    mine_type: mixed ? "mixed" : "at",
    atm: +$("#pm-atm").value,
    apm: mixed ? +$("#pm-apm").value : null,
    time_gap: +$("#pm-gap").value,
  };
}

async function calcParams() {
  const out = $("#pm-result");
  try {
    const r = await api("/api/density/calc", { method: "POST", json: paramsBody() });
    out.innerHTML = paramsHtml(r, true);
  } catch (err) {
    out.innerHTML = `<p class="warn">${esc(err.message)}</p>`;
  }
}

function paramsHtml(r, full) {
  const t = state.tracking;
  const strip = t?.strip_length_m != null
    ? `<div class="kv"><span>Planned strip (start → end)</span><span>${fmtM(t.strip_length_m)}</span></div>` : "";
  const head = `
    <div class="kv"><span>Frontage covered</span><b>${r.frontage_m} m</b></div>
    <div class="kv"><span>Required vehicle speed</span><b>${r.required_speed_kmh} km/h</b></div>
    <div class="kv"><span>Space interval b/w canisters</span><span>${r.interval_m} m</span></div>
    ${strip}`;
  if (!full) return head;
  const checks = r.checks.map((c) => `<li class="${c.ok ? "" : "warn"}">${c.ok ? "✓" : "⚠"} ${esc(c.name)}: ${esc(c.formula)} = ${c.computed}; chart: ${c.table}</li>`).join("");
  const flags = r.flags.map((f) => `<li class="warn">⚠ ${esc(f)}</li>`).join("");
  return `${head}
    <div class="label" style="margin-top:10px">Taken from the chart</div>
    <ul class="small src-list">${r.rows_used.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
    <div class="label">Hand check (relationship that holds across the chart)</div>
    <ul class="small src-list">${checks}</ul>
    ${flags ? `<ul class="small src-list">${flags}</ul>` : ""}
    <p class="small muted">${esc(r.source)}. Speeds in km/h.</p>`;
}

$("#pm-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    renderTracking(await api("/api/tracking/params", { method: "PUT", json: paramsBody() }));
    paramsDlg.close();
    if (!state.tracking.end) toast("Parameters saved. Now set the end point.");
  } catch (err) { $("#pm-result").innerHTML = `<p class="warn">${esc(err.message)}</p>`; }
});

$("#btn-reset").addEventListener("click", async () => {
  if (!confirm("Clear the start and end points, parameters, progress and vehicle track?")) return;
  stopSim();
  closeNav();
  renderTracking(await api("/api/tracking/reset", { method: "POST" }));
});

// ------------------------------------------------------------ GPS

let lastSent = 0;
async function sendPosition(lat, lng, extra = {}) {
  try {
    renderTracking(await api("/api/tracking/position", { method: "POST", json: { lat, lng, ...extra } }));
  } catch (err) { toast(err.message, true); }
}

$("#btn-gps").addEventListener("click", () => {
  if (state.gpsWatch !== null) {
    navigator.geolocation.clearWatch(state.gpsWatch);
    state.gpsWatch = null;
    updateGpsUi();
    return;
  }
  if (!("geolocation" in navigator)) return toast("This browser has no geolocation", true);
  if (!window.isSecureContext) return toast("Browsers only share GPS over HTTPS (or on localhost). See the README.", true);
  stopSim();
  state.gpsWatch = navigator.geolocation.watchPosition(
    (pos) => {
      const now = Date.now();
      if (now - lastSent < 2000) return; // at most one fix every 2 s
      lastSent = now;
      const c = pos.coords;
      sendPosition(c.latitude, c.longitude, { accuracy: c.accuracy, heading: c.heading, speed: c.speed });
    },
    (err) => {
      toast(`GPS error: ${err.message}`, true);
      navigator.geolocation.clearWatch(state.gpsWatch);
      state.gpsWatch = null;
      updateGpsUi();
    },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
  );
  updateGpsUi();
});

function updateGpsUi() {
  const on = state.gpsWatch !== null, sim = !!state.sim;
  const sg = state.serialGps || {}, serialOn = !!sg.running;
  $("#btn-gps").classList.toggle("on", on);
  $("#btn-gps").textContent = on ? "Stop sharing GPS" : "Use this device's GPS";
  $("#btn-serial-gps").classList.toggle("on", serialOn);
  $("#btn-serial-gps").textContent = serialOn ? `External GPS: ${sg.port}` : "External GPS (COM)";
  $("#btn-sim").classList.toggle("on", sim);
  $("#btn-sim").textContent = sim ? "Stop simulation" : "Simulate";
  const pill = $("#gps-pill");
  const serialText = { live: `GPS live (${sg.port})`, no_fix: `${sg.port}: no fix yet`, error: `${sg.port}: error`,
    searching: `${sg.port}: connecting`, connecting: `${sg.port}: connecting` }[sg.state];
  pill.textContent = on ? "GPS live (this device)" : sim ? "Simulated vehicle" : serialOn ? serialText : "GPS off";
  pill.classList.toggle("live", on || sim || sg.state === "live");
}

// External receiver on the server's COM port (read by the server, since
// browsers cannot open serial ports).
const serialDlg = $("#serial-dialog");

function renderSerialGps(s) {
  state.serialGps = s;
  updateGpsUi();
  if (!serialDlg.open) return;
  const running = !!s.running;
  $("#sg-stop").classList.toggle("hidden", !running);
  $("#sg-connect").textContent = running ? "Reconnect" : "Connect";
  const list = $("#sg-ports");
  list.innerHTML = "";
  for (const p of s.ports || []) {
    const o = document.createElement("option");
    o.value = p.device; o.label = p.description; list.append(o);
  }
  $("#sg-found").textContent = !s.available
    ? "pyserial is not installed on the server: run  pip install pyserial  and restart."
    : s.ports && s.ports.length
      ? "Ports on the server: " + s.ports.map((p) => `${p.device} (${p.description || "serial"})`).join(", ")
      : "The server sees no serial ports. Is the receiver plugged into this computer?";
  let st = s.state === "stopped" ? "Not connected." : s.message || "";
  if (s.state === "live" && s.fix) {
    const f = s.fix;
    st = `Live from ${s.port} at ${s.baud} baud: ${f.lat.toFixed(6)}, ${f.lng.toFixed(6)}`
      + (f.sats != null ? ` · ${f.sats} satellites` : "") + (f.hdop != null ? ` · HDOP ${f.hdop}` : "")
      + (f.speed != null ? ` · ${(f.speed * 3.6).toFixed(1)} km/h` : "");
  }
  $("#sg-status").textContent = s.state === "error" ? "" : st;
  $("#sg-error").textContent = s.state === "error" ? s.error || s.message : "";
  $("#sg-error").classList.toggle("hidden", s.state !== "error");
}

async function loadSerialGps() {
  try { renderSerialGps(await api("/api/gps/serial")); } catch { /* next time */ }
}

$("#btn-serial-gps").addEventListener("click", async () => {
  serialDlg.showModal();
  await loadSerialGps();
  const s = state.serialGps || {};
  if (!$("#sg-port").value) $("#sg-port").value = s.port || (s.ports && s.ports.length === 1 ? s.ports[0].device : "");
  if (s.baud && !$("#sg-baud").value) $("#sg-baud").value = String(s.baud);
});
$("#sg-close").addEventListener("click", () => serialDlg.close());
$("#sg-refresh").addEventListener("click", loadSerialGps);
$("#sg-stop").addEventListener("click", async () => {
  renderSerialGps(await api("/api/gps/serial/stop", { method: "POST" }));
});
$("#sg-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  let port = $("#sg-port").value.trim();
  if (/^com\d+$/i.test(port)) port = port.toUpperCase();
  else if (/^\d+$/.test(port)) port = "COM" + port;
  if (!port) return toast("Enter the port, e.g. COM5", true);
  const baud = $("#sg-baud").value ? Number($("#sg-baud").value) : null;
  if (state.gpsWatch !== null) $("#btn-gps").click();
  stopSim();
  $("#sg-connect").disabled = true;
  try {
    renderSerialGps(await api("/api/gps/serial/start", { method: "POST", json: { port, baud } }));
  } catch (err) {
    await loadSerialGps();
    $("#sg-error").textContent = err.message;
    $("#sg-error").classList.remove("hidden");
  } finally { $("#sg-connect").disabled = false; }
});

// Simulation: follows the navigation route to the start point (or a straight
// line from 400 m away), then lays along the strip at the required speed.
const SIM_TICK_S = 0.7;
const SIM_APPROACH_MS = 15; // simulated approach speed, m/s (demo only)

$("#btn-sim").addEventListener("click", () => {
  if (state.sim) return stopSim();
  if (routeActive()) return simulate();
  const why = readyToStart();
  if (why) return toast(why, true);
  openAmmoDialog(true, simulate);
});

async function simulate() {
  const t = state.tracking;
  if (state.gpsWatch !== null) $("#btn-gps").click();
  if (!t.vehicle) {
    const dLat = t.start[0] - t.end[0], dLng = t.start[1] - t.end[1];
    const k = 400 / Math.max(1, haversine(t.start, t.end));
    await sendPosition(t.start[0] + dLat * k + 0.002, t.start[1] + dLng * k, { accuracy: 5 });
  }
  if (!["approach", "laying"].includes(state.tracking.status)) await startMission();
  const from = [state.tracking.vehicle.lat, state.tracking.vehicle.lng];
  if (!nav.route || nav.routeTo !== t.start.join(",")) await fetchRoute(from, t.start);
  const approachPath = nav.route ? nav.route.geometry : [from, t.start];
  const pts = [
    ...resample(approachPath, SIM_APPROACH_MS * SIM_TICK_S).map((p) => [p, SIM_APPROACH_MS]),
    ...resample([t.start, t.end], (t.params.required_speed_kmh / 3.6) * SIM_TICK_S).map((p) => [p, t.params.required_speed_kmh / 3.6]),
  ];
  let i = 0;
  const go = async () => {
    if (!state.sim) return;
    if (i >= pts.length) return stopSim();
    const [[lat, lng], speed] = pts[i++];
    await sendPosition(lat, lng, { accuracy: 5, speed });
    state.sim = setTimeout(go, SIM_TICK_S * 1000);
  };
  state.sim = setTimeout(go, 0);
  updateGpsUi();
}

function resample(path, stepM) {
  const out = [];
  for (let k = 0; k + 1 < path.length; k++) {
    const a = path[k], b = path[k + 1];
    const n = Math.max(1, Math.ceil(haversine(a, b) / stepM));
    for (let i = k === 0 ? 0 : 1; i <= n; i++) out.push([a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n]);
  }
  return out;
}

function stopSim() {
  if (state.sim) clearTimeout(state.sim);
  state.sim = null;
  updateGpsUi();
}

// ------------------------------------------------------------ navigation

const nav = {
  open: false,
  route: null, // approach route from /api/route
  routeTo: null, // start point the route was made for
  cum: [], // cumulative distance at each geometry vertex
  stepAt: [], // distance along the route of each step's manoeuvre
  loading: false,
  offCount: 0,
  lastReroute: 0,
  prev: null, // previous fix, for speed when GPS gives none
  speedKmh: null,
};

async function startMission() {
  renderTracking(await api("/api/tracking/start", { method: "POST" }));
}

const routeActive = () => ["approach", "laying"].includes(state.tracking?.status);

// Before a route starts, the ammunition for it must be entered.
function readyToStart() {
  const t = state.tracking;
  if (!t?.start || !t?.end) return "Set a start and end point first";
  if (!t.params) return "Choose the minefield parameters first";
  return null;
}

$("#btn-start").addEventListener("click", () => {
  if (routeActive()) return openNav();
  const why = readyToStart();
  if (why) return toast(why, true);
  openAmmoDialog(true, async () => {
    await startMission();
    openNav();
  });
});
$("#nav-close").addEventListener("click", closeNav);

function openNav() {
  nav.open = true;
  $("#view-dashboard").classList.add("nav-open");
  $("#nav-panel").classList.remove("hidden");
  setTimeout(() => map.invalidateSize(), 50);
  updateNav(state.tracking);
}

function closeNav() {
  nav.open = false;
  $("#view-dashboard").classList.remove("nav-open");
  $("#nav-panel").classList.add("hidden");
  setTimeout(() => map.invalidateSize(), 50);
}

function resetNavRoute() {
  nav.route = null;
  nav.routeTo = null;
}

// Local flat projection, metres; fine over a few tens of km.
function toXY(o, p) {
  const k = Math.PI / 180, R = 6371000;
  return [(p[1] - o[1]) * k * R * Math.cos(o[0] * k), (p[0] - o[0]) * k * R];
}

function cumulative(path) {
  const c = [0];
  for (let i = 1; i < path.length; i++) c.push(c[i - 1] + haversine(path[i - 1], path[i]));
  return c;
}

// Where is p along the path? -> { along, off } in metres.
function locate(path, cum, p) {
  let best = { along: 0, off: Infinity };
  for (let i = 0; i + 1 < path.length; i++) {
    const [bx, by] = toXY(path[i], path[i + 1]), [px, py] = toXY(path[i], p);
    const L2 = bx * bx + by * by;
    const t = L2 ? Math.max(0, Math.min(1, (px * bx + py * by) / L2)) : 0;
    const off = Math.hypot(px - t * bx, py - t * by);
    if (off < best.off) best = { along: cum[i] + t * (cum[i + 1] - cum[i]), off };
  }
  return best;
}

async function fetchRoute(from, to) {
  if (nav.loading) return;
  nav.loading = true;
  try {
    const r = await api(`/api/route?from_lat=${from[0]}&from_lng=${from[1]}&to_lat=${to[0]}&to_lng=${to[1]}`);
    nav.route = r;
    nav.routeTo = to.join(",");
    nav.cum = cumulative(r.geometry);
    nav.stepAt = r.steps.map((s) => locate(r.geometry, nav.cum, s.location).along);
    nav.offCount = 0;
    if (nav.open) map.fitBounds([...r.geometry, ...(state.tracking.end ? [state.tracking.end] : [])], { padding: [40, 40] });
    renderTracking(state.tracking);
  } catch (err) {
    toast(`Routing failed: ${err.message}`, true);
  } finally {
    nav.loading = false;
  }
}

function currentSpeedKmh(v) {
  if (v.speed != null && v.speed >= 0) return v.speed * 3.6;
  const p = nav.prev;
  if (p && v.ts > p.ts) return (haversine([p.lat, p.lng], [v.lat, v.lng]) / (v.ts - p.ts)) * 3.6;
  return null;
}

function fmtDuration(s) {
  if (s == null || !Number.isFinite(s)) return "–";
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

function bearingDeg(a, b) {
  const k = Math.PI / 180;
  const y = Math.sin((b[1] - a[1]) * k) * Math.cos(b[0] * k);
  const x = Math.cos(a[0] * k) * Math.sin(b[0] * k) - Math.sin(a[0] * k) * Math.cos(b[0] * k) * Math.cos((b[1] - a[1]) * k);
  return (Math.atan2(y, x) / k + 360) % 360;
}
const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const compassOf = (d) => COMPASS[Math.round(d / 45) % 8];

function updateNav(t) {
  const v = t?.vehicle;
  if (v && (!nav.prev || nav.prev.ts !== v.ts)) {
    nav.speedKmh = currentSpeedKmh(v);
    nav.prev = { lat: v.lat, lng: v.lng, ts: v.ts };
  }
  if (!nav.open || !t) return;
  const params = t.params;
  const tol = state.settings?.speed_tol_pct ?? 10;
  const el = (id, html) => { $(id).innerHTML = html; };
  $("#nav-phase").textContent = { approach: "To start point", laying: "Laying", complete: "Complete" }[t.status] || t.status;

  if (!v) {
    el("#nav-current", '<div class="nav-instr">Waiting for the vehicle\'s GPS…</div><div class="small muted">Press "Use this device\'s GPS" on the device in the vehicle.</div>');
    el("#nav-stats", "");
    el("#nav-steps", "");
    $("#nav-speed").classList.add("hidden");
    return;
  }
  const here = [v.lat, v.lng];
  if (!map.getBounds().pad(-0.15).contains(here)) map.panTo(here); // keep the vehicle in view
  const stripBrg = bearingDeg(t.start, t.end);
  const layStep = `Lay along the strip: head ${compassOf(stripBrg)} (${stripBrg.toFixed(0)}°) for ${fmtM(t.strip_length_m)}${params ? ` at ${params.required_speed_kmh} km/h` : ""}`;
  let stats = [], current = "", steps = [];

  if (t.status === "approach") {
    if (!nav.route || nav.routeTo !== t.start.join(",")) fetchRoute(here, t.start);
    if (nav.route) {
      const r = nav.route;
      const total = nav.cum[nav.cum.length - 1];
      const pos = locate(r.geometry, nav.cum, here);
      if (pos.off > (state.config?.off_route_m ?? 50)) nav.offCount++; else nav.offCount = 0;
      if (nav.offCount >= 2 && Date.now() - nav.lastReroute > 15000) {
        nav.lastReroute = Date.now();
        toast("Off route – recalculating");
        nav.route = null;
        fetchRoute(here, t.start);
      }
      const remaining = Math.max(0, total - pos.along);
      let next = nav.stepAt.findIndex((d, i) => i > 0 && d > pos.along + 5);
      if (next < 0) next = r.steps.length - 1;
      const toNext = Math.max(0, nav.stepAt[next] - pos.along);
      const eta = r.duration_s != null
        ? [r.duration_s * (remaining / total), "road speeds"]
        : nav.speedKmh > 3 ? [remaining / (nav.speedKmh / 3.6), "current speed"] : [null, ""];
      current = `<div class="nav-dist">${fmtM(toNext)}</div><div class="nav-instr">${esc(r.steps[next].text)}</div>
        ${nav.offCount ? '<div class="warn small">Off route</div>' : ""}`;
      stats = [
        ["To start point", fmtM(remaining)],
        ["ETA to start", `${fmtDuration(eta[0])}${eta[1] ? ` <span class="muted small">(${eta[1]})</span>` : ""}`],
        ["Total remaining", fmtM(remaining + (t.strip_length_m || 0))],
      ];
      steps = r.steps.map((s, i) => ({ text: s.text, dist: s.distance_m, done: i < next, now: i === next }));
      if (r.source === "osrm") stats.push(["Route via", r.mode === "tracks" ? "Roads and tracks" : "Roads"]);
      if (r.warning) stats.push(["Routing", `<span class="warn small">${esc(r.warning)}</span>`]);
    } else {
      current = '<div class="nav-instr">Calculating route…</div>';
    }
    steps.push({ text: layStep, dist: t.strip_length_m }, { text: "Arrive at end point", dist: 0 });
  } else if (t.status === "laying" || t.status === "complete") {
    const done = t.status === "complete";
    const remaining = t.strip?.remaining_m ?? 0;
    current = done
      ? '<div class="nav-instr">End point reached. Laying complete.</div>'
      : `<div class="nav-dist">${fmtM(remaining)}</div><div class="nav-instr">${esc(layStep)}</div>
         ${t.strip?.off_route ? `<div class="warn small">${fmtM(t.strip.cross_track_m)} off the centreline</div>` : ""}`;
    stats = [["To end point", fmtM(remaining)], ["Strip covered", `${Math.round((t.covered || 0) * 100)}%`]];
    steps = [{ text: "Start point reached", done: true }, { text: layStep, dist: t.strip_length_m, now: !done, done }, { text: "Arrive at end point", now: done }];
  } else {
    current = '<div class="nav-instr">Press Start to begin.</div>';
  }

  // Speed box during the laying leg.
  const box = $("#nav-speed");
  if (t.status === "laying" && params) {
    const req = params.required_speed_kmh, cur = nav.speedKmh;
    const lo = req * (1 - tol / 100), hi = req * (1 + tol / 100);
    let cls = "unknown", msg = "No speed reading yet";
    if (cur != null) {
      if (cur < lo) { cls = "bad"; msg = `Too slow – speed up to ${req} km/h`; }
      else if (cur > hi) { cls = "bad"; msg = `Too fast – slow down to ${req} km/h`; }
      else { cls = "ok"; msg = "Speed within tolerance"; }
    }
    box.className = `nav-speed ${cls}`;
    box.innerHTML = `<div><div class="label">Current</div><b>${cur == null ? "–" : cur.toFixed(1)}</b> km/h</div>
      <div><div class="label">Required</div><b>${req}</b> km/h</div>
      <div class="msg">${msg}<div class="small muted">Tolerance ±${tol}% (${lo.toFixed(1)}–${hi.toFixed(1)} km/h)</div></div>`;
  } else {
    box.className = "nav-speed hidden";
  }

  el("#nav-current", current);
  el("#nav-stats", stats.map(([k, val]) => `<div class="kv"><span>${k}</span><span>${val}</span></div>`).join(""));
  el("#nav-steps", steps.map((s) => `<li class="${s.done ? "done" : ""} ${s.now ? "now" : ""}"><span>${esc(s.text)}</span>${s.dist ? `<span class="muted">${fmtM(s.dist)}</span>` : ""}</li>`).join(""));
}

// ------------------------------------------------------------ tracking render

const PHASES = {
  idle: ["idle", "Set a start point, the mine parameters and an end point."],
  planned: ["planned", "Ready. Press Start when the vehicle is ready."],
  approach: ["approach", "Vehicle moving to the start point."],
  laying: ["laying", "Vehicle progressing along the strip."],
  complete: ["complete", "End point reached."],
};

function renderTracking(t) {
  state.tracking = t;
  const { approach, strip } = layers;
  approach.clearLayers();
  strip.clearLayers();
  layers.vehicle.clearLayers();

  if (t.start && t.end) {
    const covered = t.covered || 0;
    const mid = [t.start[0] + (t.end[0] - t.start[0]) * covered, t.start[1] + (t.end[1] - t.start[1]) * covered];
    L.polyline([t.start, t.end], { color: "#4c8dff", weight: 5, opacity: 0.45 }).addTo(strip);
    if (covered > 0) L.polyline([t.start, mid], { color: "#4c8dff", weight: 5 }).addTo(strip);
  }
  if (t.start) L.marker(t.start, { icon: startIcon }).bindTooltip(`Start point · ${fmtLL(t.start)}`).addTo(strip);
  if (t.end) L.marker(t.end, { icon: endIcon }).bindTooltip(`End point · ${fmtLL(t.end)}`).addTo(strip);

  const v = t.vehicle;
  if (v) {
    const here = [v.lat, v.lng];
    if (t.trail.length > 1) L.polyline(t.trail, { color: "#f5a524", weight: 2, opacity: 0.8 }).addTo(layers.vehicle);
    if (v.accuracy) L.circle(here, { radius: v.accuracy, color: "#f5a524", weight: 1, fillOpacity: 0.06 }).addTo(layers.vehicle);
    L.marker(here, { icon: vehicleIcon, zIndexOffset: 1000 }).bindTooltip(`${fmtLL(here)} · ${new Date(v.ts * 1000).toLocaleTimeString()}`).addTo(layers.vehicle);
    if (t.start && (t.status === "approach" || t.status === "planned")) {
      if (nav.route && nav.routeTo === t.start.join(",")) {
        L.polyline(nav.route.geometry, { color: "#1b1c18", weight: 8, opacity: 0.7 }).addTo(approach);
        L.polyline(nav.route.geometry, { color: "#ffffff", weight: 4, dashArray: nav.route.source === "osrm" ? null : "6 8" }).addTo(approach);
      } else {
        L.polyline([here, t.start], { color: "#ffffff", weight: 3, dashArray: "6 8", opacity: 0.9 }).addTo(approach);
      }
    }
    if (!centredOnce) { map.setView(here, 16); centredOnce = true; }
  } else if (t.start && !centredOnce) {
    map.fitBounds([t.start, t.end || t.start], { padding: [60, 60], maxZoom: 17 });
    centredOnce = true;
  }

  const pct = Math.round((t.covered || 0) * 100);
  $("#ring").style.strokeDashoffset = String(314.16 * (1 - (t.covered || 0)));
  $("#ring-pct").textContent = `${pct}%`;
  const [pill, text] = PHASES[t.status] || PHASES.idle;
  $("#phase-pill").textContent = pill;
  $("#phase-text").textContent = text;

  const rows = [];
  if (t.start) rows.push(["Start Point", fmtLL(t.start)]);
  if (t.end) rows.push(["End Point", fmtLL(t.end)]);
  if (t.strip_length_m != null) {
    rows.push(["Strip length", `${fmtM(t.strip_length_m)}${t.end_mode === "frontage" ? " (= frontage)" : ""}`]);
    if (t.strip_bearing != null) rows.push(["Strip bearing", `${t.strip_bearing}°`]);
  }
  const p = t.params;
  if (p) {
    rows.push(["Mine type", p.mine_type === "mixed" ? `Mixed (ATM ${p.atm} / APM ${p.apm})` : `ATM only (${p.atm})`]);
    rows.push(["Time gap · speed", `${p.time_gap_s} s · ${p.required_speed_kmh} km/h`]);
    rows.push(["Frontage", `${p.frontage_m} m`]);
    if (p.flags.length) rows.push(["Chart check", "⚠ see parameters", true]);
  }
  if (t.approach && t.status === "approach") rows.push(["To start (direct)", fmtM(t.approach.distance_to_start_m)]);
  if (t.strip && (t.status === "laying" || t.status === "complete")) {
    rows.push(["Remaining", fmtM(t.strip.remaining_m)]);
    rows.push(["Off centreline", `${fmtM(t.strip.cross_track_m)}${t.strip.off_route ? " ⚠" : ""}`, t.strip.off_route]);
  }
  if (v) rows.push(["Last fix", `${Math.max(0, Math.round(Date.now() / 1000 + state.serverOffset - v.ts))} s ago`]);
  if (t.ammo) renderAmmo(t.ammo, t.firing);
  // A hand-typed end point that doesn't match the frontage.
  const diff = t.frontage_diff_m, front = t.params?.frontage_m;
  const off = diff != null && front && Math.abs(diff) > Math.max(10, 0.01 * front);
  const warn = $("#frontage-warn");
  warn.classList.toggle("hidden", !off);
  if (off) {
    warn.innerHTML = `⚠ Strip is <b>${fmtM(Math.abs(diff))} ${diff < 0 ? "shorter" : "longer"}</b> than the frontage (${front} m).
      <button class="btn sm" type="button">Snap end to frontage</button>`;
  }
  $("#track-stats").innerHTML = rows.map(([k, val, warn]) => `<div class="kv"><span>${k}</span><span class="${warn ? "warn" : ""}">${val}</span></div>`).join("");
  updateNav(t);
}

async function loadTracking() {
  try { renderTracking(await api("/api/tracking")); } catch { /* shown on next poll */ }
}

// ------------------------------------------------------------ markers

function nowServer() { return Date.now() / 1000 + state.serverOffset; }

async function loadMarkers() {
  try {
    const data = await api("/api/markers");
    state.serverOffset = data.now - Date.now() / 1000;
    state.markers = data.markers;
    renderMarkers();
  } catch { /* retry on next poll */ }
}

function markerPopup(m) {
  const left = m.expires_at - nowServer();
  return `<b>${esc(m.label)}</b> marker #${m.id}<br>
    <span class="muted">${m.lat.toFixed(6)}, ${m.lng.toFixed(6)}</span><br>
    ${m.score != null ? `Match ${(m.score * 100).toFixed(0)}% · seen in ${m.hits} frame(s)<br>` : ""}
    Source: ${esc(m.source || "–")}<br>
    Marked: ${fmtDate(m.created_at)}<br>
    Self-destruct in: <b data-countdown="${m.expires_at}">${fmtCountdown(left)}</b>
    ${m.crop ? `<img src="/api/crops/${esc(m.crop)}" alt="detection crop">` : ""}
    <div style="margin-top:8px"><button class="btn sm danger" onclick="deleteMarker(${m.id})">Remove</button></div>`;
}

window.deleteMarker = async (id) => {
  await api(`/api/markers/${id}`, { method: "DELETE" }).catch((e) => toast(e.message, true));
  map.closePopup();
  loadMarkers();
};

function renderMarkers() {
  layers.objects.clearLayers();
  layers.field.clearLayers();
  const now = nowServer();
  const live = state.markers.filter((m) => m.expires_at > now);
  for (const m of live) {
    const soon = m.expires_at - now < 3600;
    const kind = m.label === "APM" ? "apm" : "atm";
    const icon = L.divIcon({ className: "", html: `<div class="obj-icon ${kind}${soon ? " soon" : ""}"><span>${m.label === "APM" ? "AP" : "AT"}</span></div>`, iconSize: [30, 30], iconAnchor: [15, 15] });
    L.marker([m.lat, m.lng], { icon }).bindPopup(() => markerPopup(m)).addTo(layers.objects);
  }
  // Perimeter of the marked area: convex hull of the objects.
  if (live.length >= 3) {
    const hull = convexHull(live.map((m) => [m.lat, m.lng]));
    const corners = hull.map((p) => `${p[0].toFixed(6)}, ${p[1].toFixed(6)}`).join("<br>");
    L.polygon(hull, { color: "#e5484d", weight: 2, dashArray: "8 6", fillOpacity: 0.04 })
      .bindPopup(`<b>Marked area perimeter</b><br><span class="muted">Corner coordinates</span><br>${corners}`)
      .addTo(layers.field);
  }
  $("#marker-count").textContent = live.length;
  $("#marker-count-atm").textContent = live.filter((m) => m.label === "ATM").length;
  $("#marker-count-apm").textContent = live.filter((m) => m.label === "APM").length;
  const next = live.reduce((a, m) => Math.min(a, m.expires_at), Infinity);
  $("#next-expiry").textContent = Number.isFinite(next) ? fmtCountdown(next - now) : "–";
  state.liveCount = live.length;
}

function convexHull(points) {
  const pts = [...points].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const cross = (o, a, b) => (a[1] - o[1]) * (b[0] - o[0]) - (a[0] - o[0]) * (b[1] - o[1]);
  const lower = [], upper = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), p) <= 0) lower.pop();
    lower.push(p);
  }
  for (const p of pts.reverse()) {
    while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), p) <= 0) upper.pop();
    upper.push(p);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

// Tick every second: countdowns, and drop markers whose time is up.
setInterval(() => {
  const now = nowServer();
  $$("[data-countdown]").forEach((el) => { el.textContent = fmtCountdown(+el.dataset.countdown - now); });
  const live = state.markers.filter((m) => m.expires_at > now).length;
  if (live !== state.liveCount) renderMarkers();
  else {
    const next = state.markers.filter((m) => m.expires_at > now).reduce((a, m) => Math.min(a, m.expires_at), Infinity);
    $("#next-expiry").textContent = Number.isFinite(next) ? fmtCountdown(next - now) : "–";
  }
}, 1000);

$("#btn-clear-markers").addEventListener("click", async () => {
  if (!confirm("Remove all marked objects from the map?")) return;
  await api("/api/markers", { method: "DELETE" }).catch((e) => toast(e.message, true));
  loadMarkers();
});

// ------------------------------------------------------------ settings / ammo / SD

function fmtSd(hours) {
  const mins = Math.round(hours * 60);
  if (mins % 60 === 0) return `${mins / 60} hrs`;
  return mins < 60 ? `${mins} mins` : `${Math.floor(mins / 60)} hrs ${mins % 60} mins`;
}

function renderSettings(s) {
  state.settings = s;
  const sel = $("#sd-select");
  const val = String(+s.sd_hours);
  if (![...sel.options].some((o) => o.value === val)) {
    const o = new Option(fmtSd(+s.sd_hours), val);
    sel.insertBefore(o, sel.querySelector('[value="custom"]'));
  }
  sel.value = val;
  sel.dataset.current = val;
  if (document.activeElement?.name !== "pct") $("#tol-form [name=pct]").value = s.speed_tol_pct;
  $("#route-mode").value = s.route_mode || "roads";
}

async function setSd(hours) {
  const sel = $("#sd-select");
  const apply = $("#sd-apply").checked;
  if (apply && !confirm(`Set the self-destruct time of all marked objects to ${fmtSd(hours)} after they were marked? Objects older than that will be removed.`)) {
    sel.value = sel.dataset.current;
    return false;
  }
  try {
    renderSettings(await api("/api/settings/sd", { method: "PUT", json: { hours, apply_to_existing: apply } }));
    toast(`Self-destruct time set to ${fmtSd(hours)}${apply ? " for all marked objects" : " for new marks"}`);
    loadMarkers();
    return true;
  } catch (err) {
    sel.value = sel.dataset.current;
    toast(err.message, true);
    return false;
  }
}

$("#sd-select").addEventListener("change", (e) => {
  if (e.target.value !== "custom") return setSd(+e.target.value);
  const h = +e.target.dataset.current;
  const whole = Number.isInteger(h);
  $("#sd-value").value = whole ? h : Math.round(h * 60);
  $("#sd-unit").value = whole ? "h" : "m";
  $("#sd-error").classList.add("hidden");
  $("#sd-dialog").showModal();
});

$("#sd-cancel").addEventListener("click", () => {
  $("#sd-dialog").close();
  $("#sd-select").value = $("#sd-select").dataset.current;
});

$("#sd-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const v = +$("#sd-value").value;
  const hours = $("#sd-unit").value === "h" ? v : v / 60;
  if (!(v > 0) || !Number.isInteger(v)) return showError("#sd-error", "Enter a whole number");
  if (hours < 1 / 60 || hours > 272) return showError("#sd-error", "The time must be between 1 minute and 272 hrs");
  $("#sd-dialog").close();
  await setSd(hours);
});

// Ammunition card and dialog.
const TYPES = ["GBL-240", "GBL-243"];

function renderAmmo(a, firing) {
  state.ammo = a;
  $("#ammo-total").textContent = a.total;
  $("#ammo-fired").textContent = a.fired;
  const shells = (n, cls) => Array.from({ length: 6 }, (_, i) => `<i class="${i < n ? cls : ""}"></i>`).join("");
  const frac = (x) => (a.loaded ? Math.round((6 * x) / a.loaded) : 0);
  $("#shells-avail").innerHTML = shells(frac(a.loaded - a.fired), "full");
  $("#shells-fired").innerHTML = shells(frac(a.fired), "spent");
  const row = (label, key) => `<tr><td>${label}</td>${TYPES.map((t) => `<td>${a.types[t][key]}</td>`).join("")}</tr>`;
  $("#ammo-rows").innerHTML = row("Total", "total") + row("Loaded", "loaded") + row("Fired", "fired") + row("Remaining loaded", "remaining");
  let note = "";
  if (firing?.active) note = `Firing ${firing.canister}: one every ${state.tracking?.params?.time_gap_s} s`;
  else if (firing?.stopped) note = `<span class="warn">${esc(firing.stopped)}</span>`;
  const last = state.tracking?.last_route;
  if (!firing?.active && last) {
    note += `${note ? "<br>" : ""}Last route #${last.id} (${last.status}): fired ${last.fired_240} GBL-240, ${last.fired_243} GBL-243`;
  }
  $("#ammo-firing").innerHTML = note;
}

let ammoThen = null; // what to do after saving (start the route)

async function openAmmoDialog(forRoute = false, then = null) {
  ammoThen = then;
  const a = await api("/api/ammo");
  const p = state.tracking?.params;
  $("#am-title").textContent = forRoute ? "Ammunition for this route" : "Ammunition";
  $("#am-route-note").innerHTML = forRoute && p
    ? `This ${p.mine_type === "mixed" ? "mixed" : "ATM-only"} minefield fires <b>${p.mine_type === "mixed" ? "GBL-243" : "GBL-240"}</b>, one every ${p.time_gap_s} s. The fired count starts at 0 for this route.`
    : "";
  $("#am-fired-wrap").classList.toggle("hidden", forRoute);
  $("#am-submit").textContent = forRoute ? "Save & start route" : "Save";
  for (const t of TYPES) {
    $(`#am-total-${t.slice(4)}`).value = a.types[t].total;
    $(`#am-loaded-${t.slice(4)}`).value = a.types[t].loaded;
  }
  $("#am-fired").textContent = `Fired so far: GBL-240 ${a.types["GBL-240"].fired}, GBL-243 ${a.types["GBL-243"].fired}`;
  $("#am-reset").checked = false;
  $("#am-error").classList.add("hidden");
  $("#ammo-dialog").showModal();
}

$("#ammo-edit").addEventListener("click", () => openAmmoDialog(false));

$("#am-cancel").addEventListener("click", () => { ammoThen = null; $("#ammo-dialog").close(); });

$("#am-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const total = {}, loaded = {};
  for (const t of TYPES) {
    total[t] = +$(`#am-total-${t.slice(4)}`).value;
    loaded[t] = +$(`#am-loaded-${t.slice(4)}`).value;
    if (!Number.isInteger(total[t]) || !Number.isInteger(loaded[t]) || total[t] < 0 || loaded[t] < 0) {
      return showError("#am-error", "Enter whole numbers, 0 or more");
    }
  }
  try {
    renderAmmo(await api("/api/ammo", { method: "PUT", json: { total, loaded, reset_fired: $("#am-reset").checked } }), state.tracking?.firing);
  } catch (err) { return showError("#am-error", err.message); }
  if (!ammoThen) {
    $("#ammo-dialog").close();
    return toast("Ammunition updated");
  }
  try {
    await ammoThen(); // start the route; on failure the dialog stays open to fix it
    ammoThen = null;
    $("#ammo-dialog").close();
  } catch (err) { showError("#am-error", err.message); }
});

// ------------------------------------------------------------ detection

$("#detect-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const form = e.target;
  const fd = new FormData(form);
  for (const [k, v] of [...fd.entries()]) if (v === "" || (v instanceof File && !v.name)) fd.delete(k);
  const bar = $("#upload-bar");
  bar.classList.remove("hidden");
  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/detections");
  xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) bar.firstElementChild.style.width = `${(100 * ev.loaded) / ev.total}%`; };
  xhr.onload = () => {
    bar.classList.add("hidden");
    const data = JSON.parse(xhr.responseText || "{}");
    if (xhr.status >= 400) return toast(data.detail || "Upload failed", true);
    toast("Uploaded. Detection is running…");
    form.reset();
    watchJobs();
  };
  xhr.onerror = () => { bar.classList.add("hidden"); toast("Upload failed", true); };
  xhr.send(fd);
});

let jobsTimer = null;
async function loadJobs() {
  const jobs = await api("/api/jobs").catch(() => []);
  const cls = { done: "ok", error: "bad", running: "run", queued: "run" };
  $("#jobs").innerHTML = jobs.map((j) => `<tr>
    <td>${esc(j.filename)}</td>
    <td><span class="badge ${cls[j.status] || ""}">${esc(j.status)}</span></td>
    <td style="min-width:90px"><div class="bar"><i style="width:${Math.round(j.progress * 100)}%"></i></div></td>
    <td>${j.detections}</td><td>${j.markers}</td>
    <td>${j.best_crop ? `<img class="best-crop" src="/api/crops/${esc(j.best_crop)}" alt="best match" title="Best match at ${j.best_time} s, about ${j.best_size_px} px">
      <div class="small">${j.best_score.toFixed(2)}</div>` : "–"}</td>
    <td class="small muted">${esc(j.message || "")}</td></tr>`).join("")
    || '<tr><td colspan="7" class="muted">No videos processed yet.</td></tr>';
  return jobs;
}

function watchJobs() {
  clearTimeout(jobsTimer);
  const tick = async () => {
    const jobs = await loadJobs();
    if (jobs.some((j) => j.status === "running" || j.status === "queued")) jobsTimer = setTimeout(tick, 1500);
    else { loadMarkers(); jobsTimer = null; }
  };
  tick();
}

async function loadReference() {
  const names = await api("/api/reference").catch(() => []);
  const admin = state.me?.role === "admin";
  $("#ref-gallery").innerHTML = names.map((n) => `<figure><img src="/api/reference/${encodeURIComponent(n)}" alt="">
    ${esc(n.length > 18 ? n.slice(0, 16) + "…" : n)}
    ${admin ? `<br><button class="btn sm" data-crop-ref="${esc(n)}">Crop</button> <button class="btn sm danger" data-del-ref="${esc(n)}">Delete</button>` : ""}</figure>`).join("")
    || '<p class="warn small">No reference pictures yet. Detection needs at least one.</p>';
  $$("[data-crop-ref]").forEach((b) => b.addEventListener("click", () => openCrop(b.dataset.cropRef)));
  $$("[data-del-ref]").forEach((b) => b.addEventListener("click", async () => {
    await api(`/api/reference/${encodeURIComponent(b.dataset.delRef)}`, { method: "DELETE" }).catch((e) => toast(e.message, true));
    loadReference();
  }));
}

// Crop a reference picture tightly around the object: a loose crop is
// mostly background, and background matches background everywhere.
const crop = { name: null, img: null, scale: 1, box: null, drag: null };

function openCrop(name) {
  crop.name = name;
  crop.box = null;
  crop.img = new Image();
  crop.img.onload = () => {
    const c = $("#crop-canvas");
    const maxW = Math.min(560, window.innerWidth - 80), maxH = 420;
    crop.scale = Math.min(maxW / crop.img.width, maxH / crop.img.height, 8);
    c.width = Math.round(crop.img.width * crop.scale);
    c.height = Math.round(crop.img.height * crop.scale);
    drawCrop();
    $("#crop-info").textContent = `Picture ${crop.img.width} × ${crop.img.height} px. Drag a box tightly around the object.`;
    $("#crop-dialog").showModal();
  };
  crop.img.src = `/api/reference/${encodeURIComponent(name)}?t=${Date.now()}`;
}

function drawCrop() {
  const c = $("#crop-canvas"), ctx = c.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(crop.img, 0, 0, c.width, c.height);
  if (crop.box) {
    const { x, y, w, h } = crop.box;
    ctx.fillStyle = "rgba(0,0,0,0.5)";
    ctx.fillRect(0, 0, c.width, y); ctx.fillRect(0, y + h, c.width, c.height - y - h);
    ctx.fillRect(0, y, x, h); ctx.fillRect(x + w, y, c.width - x - w, h);
    ctx.strokeStyle = "#f5a524"; ctx.lineWidth = 2; ctx.strokeRect(x, y, w, h);
  }
}

function cropPoint(e) {
  const r = $("#crop-canvas").getBoundingClientRect();
  return [Math.max(0, Math.min(r.width, e.clientX - r.left)), Math.max(0, Math.min(r.height, e.clientY - r.top))];
}
$("#crop-canvas").addEventListener("pointerdown", (e) => { crop.drag = cropPoint(e); e.target.setPointerCapture(e.pointerId); });
$("#crop-canvas").addEventListener("pointermove", (e) => {
  if (!crop.drag) return;
  const [x1, y1] = crop.drag, [x2, y2] = cropPoint(e);
  crop.box = { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
  drawCrop();
  const px = (v) => Math.round(v / crop.scale);
  $("#crop-info").textContent = `Box ${px(crop.box.w)} × ${px(crop.box.h)} px`;
});
$("#crop-canvas").addEventListener("pointerup", () => { crop.drag = null; });
$("#crop-cancel").addEventListener("click", () => $("#crop-dialog").close());
$("#crop-save").addEventListener("click", async () => {
  const b = crop.box;
  if (!b || b.w / crop.scale < 6 || b.h / crop.scale < 6) return toast("Drag a box around the object first", true);
  const body = { x: Math.round(b.x / crop.scale), y: Math.round(b.y / crop.scale), w: Math.round(b.w / crop.scale), h: Math.round(b.h / crop.scale) };
  try {
    await api(`/api/reference/${encodeURIComponent(crop.name)}/crop`, { method: "POST", json: body });
    $("#crop-dialog").close();
    toast("Reference picture cropped");
    loadReference();
  } catch (err) { toast(err.message, true); }
});

$("#ref-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/reference", { method: "POST", body: new FormData(e.target) });
    e.target.reset();
    loadReference();
  } catch (err) { toast(err.message, true); }
});

// ------------------------------------------------------------ route history

async function loadRoutes() {
  const rows = await api("/api/routes").catch((e) => { toast(e.message, true); return []; });
  const cls = { complete: "ok", active: "run", abandoned: "bad" };
  const ll = (a, b) => (a == null ? "–" : `${a.toFixed(5)}, ${b.toFixed(5)}`);
  $("#routes").innerHTML = rows.map((r) => `<tr>
    <td>${r.id}</td>
    <td class="small">${fmtDate(r.started_at)}</td>
    <td class="small">${r.ended_at ? fmtDate(r.ended_at) : "–"}</td>
    <td><span class="badge ${cls[r.status] || ""}">${esc(r.status)}</span></td>
    <td>${esc(r.username || "–")}</td>
    <td class="small">${ll(r.start_lat, r.start_lng)}</td>
    <td class="small">${ll(r.end_lat, r.end_lng)}</td>
    <td>${fmtM(r.strip_length_m)}</td>
    <td class="small">${r.mine_type === "mixed" ? `Mixed ${r.atm}/${r.apm}` : `ATM only ${r.atm}`} · ${r.time_gap} s · ${r.frontage_m} m</td>
    <td>${Math.round((r.covered || 0) * 100)}%</td>
    <td>${r.fired_240}</td><td>${r.fired_243}</td>
    <td>${r.loaded_240} / ${r.loaded_243}</td></tr>`).join("")
    || '<tr><td colspan="13" class="muted">No routes started yet.</td></tr>';
}

// ------------------------------------------------------- mine reports

const MINE_STATUS_BADGE = { active: "ok", self_destructed: "muted", not_detected: "run" };
const MINE_STATUS_TEXT = { active: "active", self_destructed: "self-destructed", not_detected: "not detected" };

async function loadMines() {
  const mines = await api("/api/mines").catch((e) => { toast(e.message, true); return []; });
  const admin = state.me?.role === "admin";
  $("#mines").innerHTML = mines.map((m) => `<tr>
    <td class="small">${esc(m.serial)}</td>
    <td>${esc(m.category)}</td>
    <td class="small muted">${esc(m.identification || "–")}</td>
    <td class="small">${m.lat.toFixed(6)}, ${m.lng.toFixed(6)}</td>
    <td><span class="badge ${MINE_STATUS_BADGE[m.status] || ""}">${MINE_STATUS_TEXT[m.status] || esc(m.status)}</span></td>
    <td class="small">${m.self_destruct_at ? fmtDate(m.self_destruct_at) : "–"}</td>
    <td class="small">${m.last_confirmed_at ? fmtDate(m.last_confirmed_at) : "–"}</td>
    <td class="small">${m.last_checked_at ? fmtDate(m.last_checked_at) : "–"}</td>
    <td>${admin ? `<button class="btn sm danger" data-del-mine="${m.id}">Delete</button>` : ""}</td></tr>`).join("")
    || '<tr><td colspan="9" class="muted">No mines detected yet.</td></tr>';
  $$("[data-del-mine]").forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("Delete this mine detection report? This cannot be undone.")) return;
    await api(`/api/mines/${b.dataset.delMine}`, { method: "DELETE" }).catch((e) => toast(e.message, true));
    loadMines();
  }));
}

async function loadComparisons() {
  const rows = await api("/api/comparisons").catch((e) => { toast(e.message, true); return []; });
  const admin = state.me?.role === "admin";
  $("#comparisons").innerHTML = rows.map((r) => `<tr>
    <td>${r.id}</td>
    <td class="small">${fmtDate(r.created_at)}</td>
    <td class="small">${esc(r.source || "–")}</td>
    <td>${r.considered}</td>
    <td>${r.still_visible}</td>
    <td>${r.considered - r.still_visible}</td>
    <td><button class="btn sm" data-view-cmp="${r.id}">View</button>
      ${admin ? `<button class="btn sm danger" data-del-cmp="${r.id}">Delete</button>` : ""}</td></tr>`).join("")
    || '<tr><td colspan="7" class="muted">No comparisons yet. Upload a video of a location already surveyed to produce one.</td></tr>';
  $$("[data-view-cmp]").forEach((b) => b.addEventListener("click", () => openComparison(b.dataset.viewCmp)));
  $$("[data-del-cmp]").forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("Delete this comparison report? This cannot be undone.")) return;
    await api(`/api/comparisons/${b.dataset.delCmp}`, { method: "DELETE" }).catch((e) => toast(e.message, true));
    loadComparisons();
  }));
}

const CMP_GROUPS = [
  ["still_visible", "Still visible"],
  ["self_destructed", "No longer present — self-destructed"],
  ["requires_verification", "No longer present — requires verification"],
  ["inconclusive", "Inconclusive"],
];

async function openComparison(id) {
  const r = await api(`/api/comparisons/${id}`).catch((e) => { toast(e.message, true); return null; });
  if (!r) return;
  $("#cmp-title").textContent = `#${r.id} · ${esc(r.source || "")} · ${fmtDate(r.created_at)}`;
  $("#cmp-body").innerHTML = CMP_GROUPS.map(([key, title]) => {
    const items = r[key] || [];
    if (!items.length) return "";
    return `<div class="cmp-group"><h4>${title} (${items.length})</h4>${items.map((it) => `
      <div class="cmp-item">
        <b>${esc(it.category)}</b> <span class="small muted">${esc(it.serial)} · ${it.lat.toFixed(6)}, ${it.lng.toFixed(6)}</span>
        <div class="statement">${esc(it.statement)}</div>
      </div>`).join("")}</div>`;
  }).join("") || '<p class="muted small">No previously recorded mines fell within this flight’s coverage.</p>';
  $("#comparison-dialog").showModal();
}
$("#cmp-close").addEventListener("click", () => $("#comparison-dialog").close());

// ------------------------------------------------------------ users

async function loadUsers() {
  const users = await api("/api/users").catch((e) => { toast(e.message, true); return []; });
  $("#users").innerHTML = users.map((u) => `<tr>
    <td>${esc(u.username)}</td><td>${u.role}</td>
    <td><span class="badge ${u.active ? "ok" : "bad"}">${u.active ? "active" : "disabled"}</span></td>
    <td class="small muted">${fmtDate(u.created_at)}</td>
    <td>${u.role === "admin" ? "" : `
      <button class="btn sm" data-act="pw" data-id="${u.id}">Reset password</button>
      <button class="btn sm" data-act="toggle" data-id="${u.id}" data-active="${u.active}">${u.active ? "Disable" : "Enable"}</button>
      <button class="btn sm danger" data-act="del" data-id="${u.id}">Delete</button>`}</td></tr>`).join("");
}

$("#users").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  const id = b.dataset.id;
  try {
    if (b.dataset.act === "pw") {
      const pw = prompt("New password (min 8 characters):");
      if (!pw) return;
      await api(`/api/users/${id}`, { method: "PATCH", json: { password: pw } });
      toast("Password reset");
    } else if (b.dataset.act === "toggle") {
      await api(`/api/users/${id}`, { method: "PATCH", json: { active: b.dataset.active !== "1" } });
    } else if (b.dataset.act === "del") {
      if (!confirm("Delete this user?")) return;
      await api(`/api/users/${id}`, { method: "DELETE" });
    }
    loadUsers();
  } catch (err) { toast(err.message, true); }
});

$("#user-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api("/api/users", { method: "POST", json: { username: fd.get("username"), password: fd.get("password") } });
    e.target.reset();
    toast("User added");
    loadUsers();
  } catch (err) { toast(err.message, true); }
});

// ------------------------------------------------------------ documents

async function loadDocs() {
  const docs = await api("/api/docs").catch(() => []);
  const admin = state.me?.role === "admin";
  $("#rag-mode").textContent = state.settings?.rag_mode === "claude"
    ? "Answers are written by Claude from the retrieved excerpts (MDS_RAG_MODE=claude)."
    : "Answers are quoted from the documents on this server; nothing is sent to an external service (MDS_RAG_MODE=local).";
  $("#docs").innerHTML = docs.map((d) => `<tr><td>${esc(d.name)}</td><td>${d.chunks}</td>
    <td>${admin && d.uploaded ? `<button class="btn sm danger" data-del-doc="${esc(d.name)}">Remove</button>` : ""}</td></tr>`).join("");
  $$("[data-del-doc]").forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("Remove this document from the knowledge base?")) return;
    await api(`/api/docs/${encodeURIComponent(b.dataset.delDoc)}`, { method: "DELETE" }).catch((e) => toast(e.message, true));
    loadDocs();
  }));
}

$("#doc-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  toast("Indexing document…");
  try {
    await api("/api/docs", { method: "POST", body: new FormData(e.target) });
    e.target.reset();
    toast("Document added");
    loadDocs();
  } catch (err) { toast(err.message, true); }
});

// ------------------------------------------------------------ settings page

$("#route-mode").addEventListener("change", async (e) => {
  try {
    renderSettings(await api("/api/settings/route-mode", { method: "PUT", json: { mode: e.target.value } }));
    nav.route = null; // route again with the new mode
    nav.routeTo = null;
    if (state.tracking) renderTracking(state.tracking);
    toast(e.target.value === "tracks" ? "Routes now follow roads and tracks" : "Routes now follow roads only");
  } catch (err) { toast(err.message, true); }
});

$("#tol-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    renderSettings(await api("/api/settings/speed-tolerance", { method: "PUT", json: { pct: +new FormData(e.target).get("pct") } }));
    toast("Speed tolerance saved");
  } catch (err) { toast(err.message, true); }
});

$("#pw-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api("/api/me/password", { method: "POST", json: { current: fd.get("current"), new: fd.get("new") } });
    e.target.reset();
    toast("Password changed");
  } catch (err) { toast(err.message, true); }
});

// ------------------------------------------------------------ chat

function addMsg(role, text, sources = []) {
  const el = document.createElement("div");
  el.className = `msg ${role === "user" ? "user" : ""}`;
  const who = role === "user" ? (state.me?.username || "Operator") : "AI";
  const pages = [...new Map(sources.map((s) => [`${s.doc}:${s.page}`, s])).values()].slice(0, 5);
  el.innerHTML = `<div class="who">${esc(who)}</div><div class="bubble">${esc(text)}</div>
    ${pages.length ? `<div class="sources">${pages.map((s) => `<span title="${esc(s.excerpt)}">${esc(s.doc)} p.${s.page}</span>`).join("")}</div>` : ""}`;
  $("#chat-body").appendChild(el);
  $("#chat-body").scrollTop = 1e9;
  return el;
}

$("#chat-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = $("#chat-q").value.trim();
  if (!q) return;
  $("#chat-q").value = "";
  addMsg("user", q);
  const thinking = addMsg("ai", "…");
  try {
    const r = await api("/api/chat", { method: "POST", json: { question: q, history: state.chatHistory } });
    thinking.remove();
    addMsg("ai", r.answer, r.sources);
    state.chatHistory.push({ role: "user", content: q }, { role: "assistant", content: r.answer });
    state.chatHistory = state.chatHistory.slice(-8);
  } catch (err) {
    thinking.remove();
    addMsg("ai", `Error: ${err.message}`);
  }
});
if (window.innerWidth < 900) $("#chat").classList.add("min"); // keep the map visible on phones
$("#chat-min").addEventListener("click", () => $("#chat").classList.toggle("min"));
$("#chat-close").addEventListener("click", () => { $("#chat").classList.add("hidden"); $("#chat-open").classList.remove("hidden"); });
$("#chat-open").addEventListener("click", () => { $("#chat").classList.remove("hidden"); $("#chat-open").classList.add("hidden"); });

// ------------------------------------------------------------ boot

(async function boot() {
  state.me = await api("/api/me");
  $("#username").textContent = state.me.username;
  $("#avatar").textContent = state.me.username[0];
  if (state.me.role === "admin") $$(".admin-only").forEach((el) => el.classList.remove("hidden"));
  state.config = await api("/api/config");
  setTiles(state.config);
  renderSettings(await api("/api/settings"));
  await Promise.all([loadTracking(), loadMarkers()]);
  setInterval(loadTracking, 3000);
  loadSerialGps();
  setInterval(loadSerialGps, 3000);
  setInterval(loadMarkers, 10000);
  setInterval(async () => { try { renderSettings(await api("/api/settings")); } catch { /* next time */ } }, 15000);
  updateGpsUi();
})();
