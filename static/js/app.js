"use strict";

const CH = {};
const DATA = {};
let logStream = null;
let logSource = "app";
let selectedProcessPid = null;
let selectedServiceUnit = null;
let procLive = true;
const PROC_CHECKED = new Set();
let lastVisibleProcPids = [];
let lastActiveAlertIds = new Set();
const alertModalShown = new Map(); // id -> epoch ms

document.addEventListener("DOMContentLoaded", () => {
  initTheme();
  initTabs();
  initSidebar();
  initModal();
  initCharts();
  initLogs();
  initProcControls();
  initServiceControls();
  setInterval(() => {
    const clock = document.getElementById("clock");
    if (clock) clock.textContent = new Date().toLocaleTimeString();
  }, 1000);
  poll("/api/overview", updateOverview, 500);
  poll("/api/alerts", updateAlerts, 500);
  poll("/api/audit", updateAudit, 500);
  poll("/api/cpu", updateCPU, 500);
  poll("/api/memory", updateMemory, 500);
  poll("/api/storage", updateStorage, 500);
  poll("/api/network", updateNetwork, 500);
  poll("/api/processes", (d) => { if (procLive) updateProcesses(d); }, 500);
  poll("/api/services", updateServices, 500);
  poll("/api/sysinfo", updateSysInfo, 500);
  poll("/api/lsblk", updateLsblk, 500);
  poll("/api/connections", updateConnections, 1000);
  poll("/api/packages", updatePackages, 5000);
  initBackgroundAnimation();
});

function poll(url, fn, ms) {
  const run = async () => {
    try {
      const r = await fetch(url);
      if (r.ok) {
        const d = await r.json();
        DATA[url] = d;
        fn(d);
      }
    } catch (e) {}
  };
  run();
  setInterval(run, ms);
}

function initModal() {
  const backdrop = document.getElementById("so-modal-backdrop");
  const x = document.getElementById("so-modal-x");
  if (!backdrop) return;
  const close = () => closeModal();
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  if (x) x.addEventListener("click", close);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
  });
}

function closeModal() {
  const backdrop = document.getElementById("so-modal-backdrop");
  if (!backdrop) return;
  backdrop.classList.add("so-modal-hidden");
  backdrop.setAttribute("aria-hidden", "true");
  document.body.style.overflow = "";
}

function showModal({ title, bodyHtml, actions = [] }) {
  const backdrop = document.getElementById("so-modal-backdrop");
  const t = document.getElementById("so-modal-title");
  const b = document.getElementById("so-modal-body");
  const a = document.getElementById("so-modal-actions");
  if (!backdrop || !t || !b || !a) return;
  t.textContent = title || "Details";
  b.innerHTML = bodyHtml || "";
  a.innerHTML = actions.map((x, i) => {
    const cls = ["btn", x.danger ? "btn-danger" : (x.primary ? "active" : "")].filter(Boolean).join(" ");
    return `<button class="${cls}" data-i="${i}">${escapeHtml(x.label || "OK")}</button>`;
  }).join("") || `<button class="btn active" data-i="0">Close</button>`;
  a.querySelectorAll("button[data-i]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const i = parseInt(btn.dataset.i, 10);
      const act = actions[i];
      try { if (act && act.onClick) act.onClick(btn); } finally { if (!act || act.close !== false) closeModal(); }
    });
  });
  backdrop.classList.remove("so-modal-hidden");
  backdrop.setAttribute("aria-hidden", "false");
  document.body.style.overflow = "hidden";
}

function confirmModal({ title, bodyHtml, confirmText = "Confirm", danger = false }) {
  return new Promise((resolve) => {
    showModal({
      title,
      bodyHtml,
      actions: [
        { label: "Cancel", onClick: () => resolve(false) },
        { label: confirmText, primary: !danger, danger, onClick: () => resolve(true) }
      ]
    });
  });
}

function initTheme() {
  setTheme(localStorage.getItem("so-theme") || "dark");
}

function setTheme(t) {
  document.documentElement.setAttribute("data-theme", t);
  localStorage.setItem("so-theme", t);
  const b = document.getElementById("tBtn");
  if (b) b.textContent = t === "dark" ? "☀ Light" : "🌙 Dark";
}

window.toggleTheme = () => setTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark");

function initSidebar() {
  const saved = localStorage.getItem("so-sb") === "collapsed";
  if (saved) collapseSidebar(true);
}

window.toggleSidebar = () => {
  const sb = document.getElementById("sidebar");
  const collapsed = sb.classList.toggle("collapsed");
  document.body.classList.toggle("sb-collapsed", collapsed);
  localStorage.setItem("so-sb", collapsed ? "collapsed" : "open");
  setTimeout(() => Object.values(CH).forEach((c) => { try { c.resize(); } catch (e) {} }), 300);
};

function collapseSidebar(yes) {
  document.getElementById("sidebar").classList.toggle("collapsed", yes);
  document.body.classList.toggle("sb-collapsed", yes);
}

function initTabs() {
  const links = document.querySelectorAll(".sb-link");
  const panels = document.querySelectorAll(".panel");
  const title = document.getElementById("pageTitle");
  const T = {
    overview: "Overview",
    activity: "Activity",
    cpu: "CPU",
    memory: "Memory",
    storage: "Storage",
    network: "Network",
    processes: "Processes",
    services: "Services",
    files: "Files",
    logs: "Logs",
    terminal: "Terminal",
    system: "System Info",
    connections: "Connections",
    packages: "Packages"
  };
  links.forEach((link) => link.addEventListener("click", () => {
    const tab = link.dataset.tab;
    links.forEach((l) => l.classList.remove("active"));
    panels.forEach((p) => p.classList.remove("active"));
    link.classList.add("active");
    document.getElementById("tab-" + tab).classList.add("active");
    title.textContent = T[tab] || tab;
    setTimeout(() => Object.values(CH).forEach((c) => { try { c.resize(); } catch (e) {} }), 50);
  }));
}

window.toggleOptionalPanel = (id, forceOpen = null) => {
  const el = document.getElementById(id);
  if (!el) return;
  const shouldOpen = forceOpen === null ? el.classList.contains("optional-panel-hidden") : !!forceOpen;
  el.classList.toggle("optional-panel-hidden", !shouldOpen);
};

const cBase = {
  responsive: true,
  maintainAspectRatio: false,
  animation: false,
  interaction: { mode: "index", intersect: false },
  layout: { padding: { bottom: 22 } },
  plugins: {
    legend: { display: true, position: 'top', labels: { color: '#94a3b8', boxWidth: 10, usePointStyle: true, font: { size: 10 } } },
    tooltip: { backgroundColor: "#1e293b", borderColor: "rgba(255,255,255,.1)", borderWidth: 1 }
  },
  scales: {
    x: { grid: { color: "rgba(255,255,255,.03)" }, ticks: { maxTicksLimit: 8, maxRotation: 0, color: "#64748b", font: { size: 9 } } },
    y: { min: 0, grid: { color: "rgba(255,255,255,.03)" }, ticks: { color: "#64748b", font: { size: 9 } } }
  }
};

function lds(label, color, data = []) {
  return { 
    label, 
    data, 
    borderColor: color, 
    backgroundColor: color + "22",
    borderWidth: 2, 
    pointRadius: 0,
    pointHoverRadius: 4,
    pointBackgroundColor: color,
    tension: 0.4, 
    fill: 'start'
  };
}

function initCharts() {
  CH.overview = new Chart(document.getElementById("ch-overview"), {
    type: "line",
    data: { labels: [], datasets: [lds("CPU", "#6366f1"), lds("MEM", "#10b981"), lds("Swap", "#a855f7")] },
    options: { ...cBase, scales: { ...cBase.scales, y: { ...cBase.scales.y, min: 0, max: 100, ticks: { ...cBase.scales.y.ticks, callback: (v) => v + "%" } } } }
  });
  CH.net = new Chart(document.getElementById("ch-net"), { type: "line", data: { labels: [], datasets: [lds("RX", "#10b981"), lds("TX", "#f59e0b")] }, options: cBase });
  CH.disk = new Chart(document.getElementById("ch-disk"), { type: "line", data: { labels: [], datasets: [lds("Read", "#0ea5e9"), lds("Write", "#a855f7")] }, options: cBase });
  CH.cpuGauge = new Chart(document.getElementById("ch-cpu-gauge"), {
    type: "doughnut",
    data: { datasets: [{ data: [0, 100], backgroundColor: ["#6366f1", "rgba(255,255,255,.05)"], borderWidth: 0 }] },
    options: { responsive: true, maintainAspectRatio: false, animation: { duration: 300 }, cutout: "78%", rotation: -90, circumference: 180, plugins: { legend: { display: false }, tooltip: { enabled: false } } }
  });
  CH.cpuTimes = new Chart(document.getElementById("ch-cpu-times"), {
    type: "doughnut",
    data: { labels: ["User", "System", "Idle", "IO Wait"], datasets: [{ data: [0, 0, 0, 0], backgroundColor: ["#6366f1", "#ef4444", "rgba(255,255,255,.06)", "#f59e0b"], borderWidth: 0 }] },
    options: { responsive: true, maintainAspectRatio: false, animation: false, cutout: "55%", plugins: { legend: { position: "bottom", labels: { color: "#94a3b8", padding: 6, boxWidth: 8, font: { size: 10 } } } } }
  });
  CH.memHist = new Chart(document.getElementById("ch-mem-hist"), {
    type: "line",
    data: { labels: [], datasets: [lds("RAM Used", "#10b981"), lds("Swap Used", "#a855f7")] },
    options: { ...cBase, scales: { ...cBase.scales, y: { ...cBase.scales.y, min: 0, ticks: { ...cBase.scales.y.ticks, callback: (v) => fmtB(v) } } } }
  });
  CH.memDonut = new Chart(document.getElementById("ch-mem-donut"), {
    type: "doughnut",
    data: { labels: ["Used", "Cached", "Buffers", "Free"], datasets: [{ data: [0, 0, 0, 100], backgroundColor: ["#6366f1", "#a855f7", "#f59e0b", "rgba(255,255,255,.05)"], borderWidth: 0 }] },
    options: { responsive: true, maintainAspectRatio: false, animation: false, cutout: "72%", plugins: { legend: { position: "bottom", labels: { color: "#94a3b8", padding: 6, boxWidth: 8, font: { size: 10 } } } } }
  });
  CH.storageIO = new Chart(document.getElementById("ch-storage-io"), { type: "line", data: { labels: [], datasets: [lds("Read", "#10b981"), lds("Write", "#f59e0b")] }, options: cBase });
}

function fmtB(n) {
  if (!n || isNaN(n)) return "0B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return n.toFixed(i > 1 ? 1 : 0) + u[i];
}

function setBar(id, pct) {
  const e = document.getElementById(id);
  if (!e) return;
  e.style.width = Math.min(pct, 100) + "%";
  e.className = "bar-fill" + (pct >= 90 ? " crit" : pct >= 70 ? " warn" : "");
}

function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[m]));
}

function renderStackItems(items, emptyText, mapper) {
  if (!items || !items.length) return `<span class="text-dim">${emptyText}</span>`;
  return items.map(mapper).join("");
}

function updateOverview(d) {
  document.getElementById("o-cpu").textContent = d.cpu.toFixed(1) + "%";
  document.getElementById("o-mem").textContent = d.mem.toFixed(1) + "%";
  document.getElementById("o-swap").textContent = d.swap.toFixed(1) + "%";
  document.getElementById("o-rx").textContent = d.net_rx;
  document.getElementById("o-tx").textContent = d.net_tx;
  document.getElementById("o-disk").textContent = "R:" + d.disk_r + " W:" + d.disk_w;
  document.getElementById("sb-up").textContent = "up " + d.uptime;
  document.getElementById("sb-load").textContent = "load " + d.load.join(" ");
  document.getElementById("sb-cpu-bar").style.width = d.cpu.toFixed(0) + "%";
  document.getElementById("sb-mem-bar").style.width = d.mem.toFixed(0) + "%";
  setBar("o-cpu-bar", d.cpu);
  setBar("o-mem-bar", d.mem);
  setBar("o-swap-bar", d.swap);
  const h = d.history;
  if (!h || !h.ts) return;
  CH.overview.data.labels = h.ts;
  CH.overview.data.datasets[0].data = h.cpu;
  CH.overview.data.datasets[1].data = h.mem;
  CH.overview.data.datasets[2].data = h.swap;
  CH.overview.update("none");
  CH.net.data.labels = h.ts;
  CH.net.data.datasets[0].data = h.net_rx;
  CH.net.data.datasets[1].data = h.net_tx;
  CH.net.update("none");
  CH.disk.data.labels = h.ts;
  CH.disk.data.datasets[0].data = h.disk_r;
  CH.disk.data.datasets[1].data = h.disk_w;
  CH.disk.update("none");
  CH.storageIO.data.labels = h.ts;
  CH.storageIO.data.datasets[0].data = h.disk_r;
  CH.storageIO.data.datasets[1].data = h.disk_w;
  CH.storageIO.update("none");
  document.getElementById("load-display").innerHTML = d.load.map((v, i) => `<span style="margin:0 10px">${["1m", "5m", "15m"][i]}: <b>${v}</b></span>`).join("");
}

function updateAlerts(d) {
  const activeHtml = renderStackItems(d.active, "No active alerts", (a) => `
    <div class="stack-item alert-item ${a.level}" role="button" tabindex="0" onclick="openAlertModal('${escapeHtml(a.id)}', true)">
      <div>
        <div class="stack-title">${escapeHtml(a.summary)}</div>
        <div class="stack-meta">${escapeHtml(a.source)} · ${escapeHtml(a.ts)}</div>
      </div>
      <div class="alert-value">${escapeHtml(a.value)}</div>
    </div>`);
  const recentHtml = renderStackItems(d.recent, "No recent alerts", (a) => `
    <div class="stack-item" role="button" tabindex="0" onclick="openAlertModal('${escapeHtml(a.id)}', false)">
      <div>
        <div class="stack-title">${escapeHtml(a.summary)}</div>
        <div class="stack-meta">${escapeHtml(a.source)} · ${escapeHtml(a.ts)}</div>
      </div>
      <div class="status-chip ${a.level}">${escapeHtml(a.value)}</div>
    </div>`);
  const summary = document.getElementById("alert-summary");
  if (summary) summary.innerHTML = activeHtml;
  const act = document.getElementById("activity-alerts");
  if (act) act.innerHTML = activeHtml;
  document.getElementById("overview-alert-history").innerHTML = recentHtml;
  document.getElementById("activity-alert-history").innerHTML = recentHtml;
  
  const dot = document.getElementById("dot-activity");
  if (dot) dot.classList.toggle("active", (d.active || []).length > 0);

  // Auto-pop a glass modal for new critical alerts (once per id per 60s).
  const nextActive = new Set((d.active || []).map((x) => x.id));
  const newlyActive = (d.active || []).filter((x) => !lastActiveAlertIds.has(x.id));
  newlyActive.filter((x) => x.level === "critical").forEach((x) => {
    const last = alertModalShown.get(x.id) || 0;
    const now = Date.now();
    if (now - last < 60_000) return;
    alertModalShown.set(x.id, now);
    openAlertModal(x.id, true);
  });
  lastActiveAlertIds = nextActive;
}

window.openAlertModal = (id, preferActive = true) => {
  const d = DATA["/api/alerts"];
  const all = []
    .concat(preferActive ? (d?.active || []) : [])
    .concat(preferActive ? [] : (d?.active || []))
    .concat(d?.recent || []);
  const a = all.find((x) => String(x.id) === String(id));
  if (!a) return;
  showModal({
    title: "Alert",
    bodyHtml: `
      <div class="so-kv">
        <div class="k">Summary</div><div class="v" style="font-family:inherit">${escapeHtml(a.summary)}</div>
        <div class="k">Level</div><div class="v">${escapeHtml(a.level)}</div>
        <div class="k">Value</div><div class="v">${escapeHtml(a.value)}</div>
        <div class="k">Source</div><div class="v">${escapeHtml(a.source)}</div>
        <div class="k">Time</div><div class="v">${escapeHtml(a.ts)}</div>
        <div class="k">ID</div><div class="v">${escapeHtml(a.id)}</div>
      </div>
    `,
    actions: [{ label: "Close", primary: true }]
  });
};

function updateAudit(rows) {
  const body = document.getElementById("audit-body");
  body.innerHTML = rows.map((r) => `
    <tr>
      <td class="mono text-dim">${escapeHtml(r.ts)}</td>
      <td>${escapeHtml(r.user || "system")}</td>
      <td><strong>${escapeHtml(r.action)}</strong></td>
      <td class="mono text-dim">${escapeHtml(r.target || "—")}</td>
      <td><span class="status-chip ${r.status === "ok" ? "ok" : "warn"}">${escapeHtml(r.status)}</span></td>
      <td class="text-dim">${escapeHtml(r.detail || "—")}</td>
    </tr>`).join("");
  document.getElementById("overview-audit").innerHTML = renderStackItems(rows.slice(0, 8), "Waiting for activity…", (r) => `
    <div class="stack-item">
      <div>
        <div class="stack-title">${escapeHtml(r.action)}</div>
        <div class="stack-meta">${escapeHtml(r.user || "system")} · ${escapeHtml(r.ts)}</div>
      </div>
      <div class="status-chip ${r.status === "ok" ? "ok" : "warn"}">${escapeHtml(r.status)}</div>
    </div>`);
}

function updateCPU(d) {
  CH.cpuGauge.data.datasets[0].data = [d.total, 100 - d.total];
  CH.cpuGauge.data.datasets[0].backgroundColor = [d.total >= 85 ? "#ef4444" : d.total >= 60 ? "#f59e0b" : "#6366f1", "rgba(255,255,255,.05)"];
  CH.cpuGauge.update();
  document.getElementById("cpu-gauge-lbl").textContent = d.total.toFixed(1) + "%";
  CH.cpuTimes.data.datasets[0].data = [d.times.user, d.times.system, d.times.idle, d.times.iowait];
  CH.cpuTimes.update("none");
  document.getElementById("core-bars-wrap").innerHTML = d.per_core.map((v, i) => {
    const col = v >= 85 ? "#ef4444" : v >= 60 ? "#f59e0b" : "#6366f1";
    return `<div class="core-bar-item"><span class="core-bar-label">Core ${i}</span><div class="core-bar-track"><div class="core-bar-fill" style="width:${v}%;background:${col}"></div><span class="core-bar-pct">${v.toFixed(0)}%</span></div></div>`;
  }).join("");
  document.getElementById("cpu-details").innerHTML = [
    ["Total", d.total.toFixed(1) + "%"], ["Physical", d.phys], ["Logical", d.logical],
    ["Freq", d.freq + " MHz"], ["Max Freq", d.freq_max + " MHz"],
    ["Ctx Switches", d.ctx_switches?.toLocaleString()], ["Interrupts", d.interrupts?.toLocaleString()]
  ].map(([k, v]) => `<div class="dl-row"><span class="dl-k">${k}</span><span class="dl-v">${v || "—"}</span></div>`).join("");
  const es = Object.values(d.temps || {}).flat();
  document.getElementById("cpu-temps").innerHTML = es.length ? es.slice(0, 12).map((t) => {
    const c = t.cur >= (t.crit || 95) ? "text-red" : t.cur >= (t.high || 75) ? "text-orange" : "text-green";
    return `<div class="dl-row"><span class="dl-k">${t.label}</span><span class="dl-v ${c}">${t.cur}°C</span></div>`;
  }).join("") : '<span class="text-dim">No sensors detected</span>';
}

function updateMemory(d) {
  document.getElementById("mem-hist-title").textContent = "Memory History (RAM: " + d.total + " · Swap: " + d.swap_total + ")";
  document.getElementById("mem-kpi").innerHTML = `
    <div class="kpi"><div class="kpi-label">USED</div><div class="kpi-val">${d.used}</div><div class="bar"><div class="bar-fill" style="width:${d.pct}%"></div></div></div>
    <div class="kpi"><div class="kpi-label">FREE</div><div class="kpi-val">${d.avail}</div></div>
    <div class="kpi"><div class="kpi-label">TOTAL</div><div class="kpi-val">${d.total}</div></div>
  `;
  document.getElementById("ram-details").innerHTML = [
    ["Total RAM", d.total], ["Used", d.used + " (" + d.pct + "%)"], ["Available", d.avail], ["Cached", d.cached],
    ["Buffers", d.buffers], ["Active", d.active || "—"], ["Inactive", d.inactive || "—"], ["Shared", d.shared || "—"], ["Slab", d.slab || "—"]
  ].map(([k, v]) => `<div class="dl-row"><span class="dl-k">${k}</span><span class="dl-v">${v}</span></div>`).join("");
  document.getElementById("swap-details").innerHTML = [
    ["Total Swap", d.swap_total], ["Used", d.swap_used + " (" + d.swap_pct + "%)"], ["Free", d.swap_free], ["Swap In", d.swap_sin || "—"], ["Swap Out", d.swap_sout || "—"]
  ].map(([k, v]) => `<div class="dl-row"><span class="dl-k">${k}</span><span class="dl-v">${v}</span></div>`).join("");
  CH.memDonut.data.datasets[0].data = [d.raw_used, d.raw_cached, d.raw_buffers, d.raw_free];
  CH.memDonut.update("none");
  const ov = DATA["/api/overview"];
  if (ov && ov.history) {
    const ramHistory = ov.history.mem_used_bytes || [];
    const swapHistory = ov.history.swap_used_bytes || [];
    CH.memHist.data.labels = ov.history.ts;
    CH.memHist.data.datasets[0].data = ramHistory;
    CH.memHist.data.datasets[1].data = swapHistory;
    const allValues = ramHistory.concat(swapHistory).concat([d.total_bytes, d.swap_total_bytes || 0]).filter((n) => Number.isFinite(n));
    const maxVal = allValues.length ? Math.max(...allValues) : d.total_bytes;
    CH.memHist.options.scales.y.suggestedMax = Math.ceil(maxVal * 1.08);
    CH.memHist.options.scales.y.max = Math.ceil(maxVal * 1.08);
    CH.memHist.update("none");
  }
}

function updateStorage(disks) {
  document.getElementById("storage-grid").innerHTML = disks.map((d) => `
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:10px">
        <div><div style="font-weight:700;color:var(--primary);font-size:.9rem">${d.dev}</div><div class="text-dim" style="font-size:.72rem">${d.mount} · ${d.fs}${d.opts ? " · " + d.opts : ""}</div></div>
        <div class="kpi-val sm">${d.pct}%</div>
      </div>
      <div class="bar" style="height:6px"><div class="bar-fill${d.pct >= 90 ? " crit" : d.pct >= 75 ? " warn" : ""}" style="width:${d.pct}%"></div></div>
      <div style="display:flex;justify-content:space-between;font-size:.75rem;color:var(--text-2);margin-top:8px">
        <span>Used: ${d.used}</span><span>Free: ${d.free}</span><span>Total: ${d.total}</span>
      </div>
      <div style="margin-top:8px;display:flex;gap:6px">
        <button class="svc-btn" onclick="umountDisk('${d.mount}')">⏏ Unmount</button>
      </div>
    </div>`).join("");
}

function updateLsblk(data) {
  const devs = data.blockdevices || [];
  let rows = "";
  function walk(dev, indent) {
    rows += `<tr><td style="padding-left:${indent * 16 + 12}px">${indent > 0 ? "└─ " : ""}${dev.name}</td><td>${dev.size || "—"}</td><td>${dev.type || "—"}</td><td>${dev.fstype || "—"}</td><td>${dev.mountpoint || "—"}</td><td>${dev.model || "—"}</td></tr>`;
    (dev.children || []).forEach((c) => walk(c, indent + 1));
  }
  devs.forEach((d) => walk(d, 0));
  document.getElementById("lsblk-wrap").innerHTML = `<table><thead><tr><th>Name</th><th>Size</th><th>Type</th><th>FS</th><th>Mount</th><th>Model</th></tr></thead><tbody>${rows}</tbody></table>`;
}

window.umountDisk = async (mp) => {
  const ok = await confirmModal({
    title: "Unmount Volume",
    bodyHtml: `<div class="text-dim">Unmount <strong>${escapeHtml(mp)}</strong>?</div>`,
    confirmText: "Unmount",
    danger: true
  });
  if (!ok) return;
  try {
    const r = await fetch("/api/storage/umount", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mountpoint: mp }) });
    const d = await r.json();
    if (!d.ok) showModal({ title: "Unmount Failed", bodyHtml: `<div class="text-red mono">${escapeHtml(d.error || d.out || 'Unknown error')}</div>`, actions: [{ label: 'Close', primary: true }] });
  } catch (e) {
    showModal({ title: "Unmount Failed", bodyHtml: `<div class="text-red mono">${escapeHtml(String(e))}</div>`, actions: [{ label: 'Close', primary: true }] });
  }
};

function updateNetwork(ifaces) {
  document.getElementById("net-grid").innerHTML = ifaces.map((i) => {
    const isUp = i.up;
    const btnClass = isUp ? "iface-btn down-btn" : "iface-btn up-btn";
    const btnText = isUp ? "↓ Bring Down" : "↑ Bring Up";
    const btnAction = isUp ? "down" : "up";
    return `<div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;padding-bottom:10px;border-bottom:1px solid var(--border)">
        <div style="display:flex;align-items:center;gap:8px"><span style="width:8px;height:8px;border-radius:50%;background:${isUp ? 'var(--green)' : 'var(--red)'};box-shadow:0 0 6px ${isUp ? 'var(--green-glow)' : 'rgba(239,68,68,.3)'}"></span><strong style="color:var(--primary);font-size:.95rem">${i.name}</strong></div>
        <div style="display:flex;gap:6px;align-items:center"><span style="font-size:.7rem;font-weight:700;color:${isUp ? 'var(--green)' : 'var(--red)'};padding:2px 8px;background:${isUp ? 'rgba(16,185,129,.1)' : 'rgba(239,68,68,.1)'};border-radius:4px">${isUp ? 'UP' : 'DOWN'}</span><button class="${btnClass}" onclick="ifaceAction('${i.name}','${btnAction}')">${btnText}</button></div>
      </div>
      <div class="dl-row"><span class="dl-k">IPv4</span><span class="dl-v">${i.ip4}</span></div>
      <div class="dl-row"><span class="dl-k">IPv6</span><span class="dl-v" style="font-size:.68rem;word-break:break-word">${i.ip6}</span></div>
      <div class="dl-row"><span class="dl-k">MAC</span><span class="dl-v">${i.mac}</span></div>
      <div class="dl-row"><span class="dl-k">Speed</span><span class="dl-v">${i.speed} Mbps</span></div>
      <div class="dl-row"><span class="dl-k">MTU</span><span class="dl-v">${i.mtu}</span></div>
      <div style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--border);display:grid;grid-template-columns:1fr 1fr;gap:3px;font-size:.75rem">
        <div class="dl-row"><span class="dl-k">RX</span><span class="dl-v text-green">${i.rx}</span></div>
        <div class="dl-row"><span class="dl-k">TX</span><span class="dl-v text-primary">${i.tx}</span></div>
        <div class="dl-row"><span class="dl-k">Pkts In</span><span class="dl-v">${i.pkt_rx.toLocaleString()}</span></div>
        <div class="dl-row"><span class="dl-k">Pkts Out</span><span class="dl-v">${i.pkt_tx.toLocaleString()}</span></div>
        <div class="dl-row"><span class="dl-k">Errors</span><span class="dl-v ${(i.err_in + i.err_out) > 0 ? 'text-red' : ''}">${i.err_in} / ${i.err_out}</span></div>
        <div class="dl-row"><span class="dl-k">Drops</span><span class="dl-v ${(i.drop_in + i.drop_out) > 0 ? 'text-orange' : ''}">${i.drop_in} / ${i.drop_out}</span></div>
      </div>
    </div>`;
  }).join("");
}

window.ifaceAction = async (name, action) => {
  const ok = await confirmModal({
    title: `${action.toUpperCase()} Interface`,
    bodyHtml: `<div class="text-dim">Are you sure you want to <strong>${escapeHtml(action)}</strong> interface <span class="mono">${escapeHtml(name)}</span>?</div>`,
    confirmText: action.toUpperCase(),
    danger: action === "down"
  });
  if (!ok) return;
  try {
    const r = await fetch(`/api/iface/${name}/${action}`, { method: "POST" });
    const d = await r.json();
    if (!d.ok) showModal({ title: "Interface Action Failed", bodyHtml: `<div class="text-red mono">${escapeHtml(d.error || d.out || 'Unknown error')}</div>`, actions: [{ label: 'Close', primary: true }] });
  } catch (e) {
    showModal({ title: "Interface Action Failed", bodyHtml: `<div class="text-red mono">${escapeHtml(String(e))}</div>`, actions: [{ label: 'Close', primary: true }] });
  }
};

function initProcControls() {
  document.getElementById("proc-check-all").addEventListener("change", function () {
    const want = this.checked;
    lastVisibleProcPids.forEach((pid) => {
      if (want) PROC_CHECKED.add(pid);
      else PROC_CHECKED.delete(pid);
    });
    const cached = DATA["/api/processes"];
    if (cached) updateProcesses(cached);
  });
  document.getElementById("proc-q").addEventListener("input", () => {
    const d = DATA["/api/processes"];
    if (d) updateProcesses(d);
  });
}

function updateKillBtn() {
  const checked = PROC_CHECKED.size;
  const btn = document.getElementById("killSelectedBtn");
  btn.disabled = checked === 0;
  btn.textContent = checked > 0 ? `Kill Selected (${checked})` : "Kill Selected";
}

function updateProcLiveBtn() {
  const btn = document.getElementById("procLiveBtn");
  if (!btn) return;
  if (procLive) {
    btn.textContent = "Stop Live";
    btn.classList.remove("active");
  } else {
    btn.textContent = "Resume Live";
    btn.classList.add("active");
  }
}

window.toggleProcLive = () => {
  procLive = !procLive;
  updateProcLiveBtn();
  if (procLive) {
    const cached = DATA["/api/processes"];
    if (cached) updateProcesses(cached);
  }
};

function updateProcesses(procs) {
  const q = document.getElementById("proc-q").value.toLowerCase();
  const filtered = procs.filter((p) => p.name.toLowerCase().includes(q) || String(p.pid).includes(q) || p.user.toLowerCase().includes(q));
  lastVisibleProcPids = filtered.map((p) => p.pid);
  document.getElementById("proc-tb").innerHTML = filtered.map((p) => `
    <tr class="${selectedProcessPid === p.pid ? "row-selected" : ""}">
      <td><input type="checkbox" class="proc-chk" data-pid="${p.pid}" ${PROC_CHECKED.has(p.pid) ? "checked" : ""} onchange="procToggle(${p.pid}, this.checked)"></td>
      <td class="mono">${p.pid}</td>
      <td><button class="linkish" onclick="loadProcessDetail(${p.pid})">${escapeHtml(p.name)}</button><div class="row-subtext">${escapeHtml(p.cmd)}</div></td>
      <td class="mono text-dim">${escapeHtml(p.user)}</td>
      <td><span style="color:${p.cpu > 50 ? 'var(--red)' : p.cpu > 10 ? 'var(--orange)' : 'var(--primary)'};font-weight:600">${p.cpu}%</span></td>
      <td>${p.mem}%</td>
      <td class="text-dim">${p.thr}</td>
      <td><span style="font-size:.7rem;padding:2px 6px;border-radius:4px;background:${p.st === 'running' ? 'rgba(16,185,129,.08)' : p.st === 'zombie' ? 'rgba(239,68,68,.08)' : 'rgba(0,0,0,.03)'};color:${p.st === 'running' ? 'var(--green)' : p.st === 'zombie' ? 'var(--red)' : 'var(--text-2)'}">${p.st}</span></td>
      <td><button class="kill-btn" onclick="killPid(${p.pid})">Kill</button></td>
    </tr>`).join("");
  document.getElementById("proc-check-all").checked = lastVisibleProcPids.length > 0 && lastVisibleProcPids.every((pid) => PROC_CHECKED.has(pid));
  updateKillBtn();
}

window.procToggle = (pid, checked) => {
  if (checked) PROC_CHECKED.add(pid);
  else PROC_CHECKED.delete(pid);
  updateKillBtn();
};

window.loadProcessDetail = async (pid) => {
  selectedProcessPid = pid;
  toggleOptionalPanel("proc-detail-card", true);
  const panel = document.getElementById("proc-detail");
  panel.innerHTML = '<div class="skel" style="height:160px"></div>';
  try {
    const r = await fetch(`/api/processes/${pid}`);
    const d = await r.json();
    if (!r.ok || d.error) {
      panel.innerHTML = `<span class="text-red">${escapeHtml(d.error || "Could not load process detail")}</span>`;
      return;
    }
    panel.innerHTML = [
      ["PID", d.pid], ["Name", d.name], ["User", d.username], ["Status", d.status], ["CPU", d.cpu + "%"], ["Memory", d.mem_pct + "% (" + d.rss + ")"],
      ["Threads", d.threads], ["Started", d.started], ["Parent", d.parent ? `${d.parent.name} (${d.parent.pid})` : "—"], ["CWD", d.cwd], ["Executable", d.exe], ["Command", d.cmdline]
    ].map(([k, v]) => `<div class="dl-row"><span class="dl-k">${escapeHtml(k)}</span><span class="dl-v">${escapeHtml(v)}</span></div>`).join("") +
    `<div class="detail-block"><div class="detail-block-title">Children</div>${(d.children || []).length ? d.children.map((c) => `<div class="row-subtext">${escapeHtml(c.name)} (${c.pid})</div>`).join("") : '<span class="text-dim">No child processes</span>'}</div>` +
    `<div class="detail-block"><div class="detail-block-title">Open Files</div>${(d.open_files || []).length ? d.open_files.map((f) => `<div class="row-subtext mono">${escapeHtml(f)}</div>`).join("") : '<span class="text-dim">No open files visible</span>'}</div>` +
    `<div class="detail-block"><div class="detail-block-title">Connections</div>${(d.connections || []).length ? d.connections.map((c) => `<div class="row-subtext mono">${escapeHtml(c)}</div>`).join("") : '<span class="text-dim">No active socket info</span>'}</div>`;
    const cached = DATA["/api/processes"];
    if (procLive && cached) updateProcesses(cached);
  } catch (e) {
    panel.innerHTML = `<span class="text-red">${escapeHtml(e.message)}</span>`;
  }
};

window.killPid = async (pid) => {
  const ok = await confirmModal({
    title: "Kill Process",
    bodyHtml: `<div class="text-dim">Send SIGTERM (15) to PID <span class="mono">${escapeHtml(pid)}</span>?</div>`,
    confirmText: "Kill",
    danger: true
  });
  if (!ok) return;
  try {
    const r = await fetch("/api/kill", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pids: [pid] }) });
    const d = await r.json();
    const status = d[String(pid)];
    if (status && status !== "ok") {
      showModal({ title: "Kill Failed", bodyHtml: `<div class="text-red mono">${escapeHtml(String(status))}</div>`, actions: [{ label: "Close", primary: true }] });
    } else {
      const cached = DATA["/api/processes"];
      if (procLive && cached) updateProcesses(cached);
    }
  } catch (e) {
    showModal({ title: "Kill Failed", bodyHtml: `<div class="text-red mono">${escapeHtml(e.message || String(e))}</div>`, actions: [{ label: "Close", primary: true }] });
  }
};

window.killSelected = async () => {
  const pids = [...PROC_CHECKED.values()];
  if (!pids.length) return;
  const ok = await confirmModal({
    title: "Kill Selected",
    bodyHtml: `<div class="text-dim">Send SIGTERM (15) to <span class="mono">${pids.length}</span> process(es)?</div>`,
    confirmText: "Kill",
    danger: true
  });
  if (!ok) return;
  try {
    const r = await fetch("/api/kill", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pids }) });
    const d = await r.json();
    const fails = Object.entries(d).filter(([, v]) => v && v !== "ok");
    if (fails.length) {
      showModal({
        title: "Some Kills Failed",
        bodyHtml: `<div class="mono">${fails.map(([p, e]) => `${escapeHtml(p)}: ${escapeHtml(String(e))}`).join("<br>")}</div>`,
        actions: [{ label: "Close", primary: true }]
      });
    }
    pids.forEach((pid) => PROC_CHECKED.delete(pid));
    document.getElementById("proc-check-all").checked = false;
    const cached = DATA["/api/processes"];
    if (procLive && cached) updateProcesses(cached);
  } catch (e) {
    showModal({ title: "Kill Failed", bodyHtml: `<div class="text-red mono">${escapeHtml(e.message || String(e))}</div>`, actions: [{ label: "Close", primary: true }] });
  }
};

window.updateKillBtn = updateKillBtn;

function initServiceControls() {
  document.getElementById("svc-q").addEventListener("input", () => {
    const d = DATA["/api/services"];
    if (d) updateServices(d);
  });
}

window.fetchSvc = () => {
  const d = DATA["/api/services"];
  if (d) updateServices(d);
};

function updateServices(data) {
  if (data.error) return;
  const q = document.getElementById("svc-q").value.toLowerCase();
  const f = data.filter((s) => s.unit.toLowerCase().includes(q) || s.desc.toLowerCase().includes(q));
  
  const list = document.getElementById("svc-tb");
  list.innerHTML = f.map((s) => {
    const isActive = s.active === "active";
    const isFailed = s.sub === "failed" || s.active === "failed";
    const statusClass = isFailed ? "failed" : (isActive ? "active" : "inactive");
    
    return `
      <div class="svc-item ${selectedServiceUnit === s.unit ? "active" : ""}" data-unit="${escapeHtml(s.unit)}" onclick="showServiceModal('${escapeHtml(s.unit)}')">
        <span class="svc-dot ${statusClass}"></span>
        <div class="svc-item-info">
          <div style="font-weight:700; font-size:.85rem">${escapeHtml(s.unit)}</div>
          <div style="font-size:.65rem; color:var(--text-3); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; width:220px">${escapeHtml(s.desc)}</div>
        </div>
      </div>`;
  }).join("");
}

window.showServiceModal = async (unit) => {
  selectedServiceUnit = unit;
  document.querySelectorAll(".svc-item").forEach(item => {
    item.classList.toggle("active", item.dataset.unit === unit);
  });

  showModal({
    title: `Service ${escapeHtml(unit)}`,
    bodyHtml: `<div class="modal-loader"><span></span><span></span><span></span></div><p style="margin-top:16px;color:var(--text-2);">Loading service details...</p>`,
    actions: [{ label: "Close", primary: true }]
  });

  try {
    const r = await fetch(`/api/services/${encodeURIComponent(unit)}/detail`);
    const d = await r.json();
    if (!r.ok || d.error) {
      showModal({
        title: `Service ${escapeHtml(unit)}`,
        bodyHtml: `<div class="text-red">${escapeHtml(d.error || "Could not load service detail")}</div>`,
        actions: [{ label: "Close", primary: true }]
      });
      return;
    }

    const det = d.details || {};
    const isActive = det.ActiveState === "active";
    const enabled = det.UnitFileState === "enabled";
    const statusClass = isActive ? "service-active" : "service-inactive";

    const metricsHtml = `
      <div class="svc-modal-stats">
        <div class="svc-metric-card"><div class="metric-label">Memory</div><div class="metric-value">${det.MemoryCurrent ? fmtB(Number(det.MemoryCurrent)) : "—"}</div></div>
        <div class="svc-metric-card"><div class="metric-label">CPU Time</div><div class="metric-value">${det.CPUUsageNSec ? (Number(det.CPUUsageNSec) / 1e9).toFixed(1) + "s" : "—"}</div></div>
        <div class="svc-metric-card"><div class="metric-label">Tasks</div><div class="metric-value">${det.TasksCurrent || "—"}</div></div>
        <div class="svc-metric-card"><div class="metric-label">Main PID</div><div class="metric-value">${det.MainPID || det.ExecMainPID || "—"}</div></div>
      </div>`;

    const detailsHtml = [
      ["Description", det.Description],
      ["Active", det.ActiveState],
      ["Sub", det.SubState],
      ["Enabled", det.UnitFileState],
      ["Type", det.Type],
      ["Load State", det.LoadState],
      ["Restart Count", det.RestartCount],
      ["Active Since", det.ActiveEnterTimestamp],
      ["Fragment", det.FragmentPath]
    ].map(([k, v]) => `
      <div class="dl-row">
        <span class="dl-k">${escapeHtml(k)}</span>
        <span class="dl-v">${escapeHtml(v || "—")}</span>
      </div>
    `).join("");

    const logsHtml = (d.logs || []).length
      ? d.logs.map((line) => `<div class="row-subtext mono">${escapeHtml(line)}</div>`).join("")
      : '<div class="text-dim">No recent logs</div>';

    const actionButtons = [
      {
        label: isActive ? "Stop" : "Start",
        primary: !isActive,
        danger: isActive,
        close: false,
        onClick: () => svcAction(isActive ? "stop" : "start", unit)
      },
      {
        label: "Restart",
        onClick: () => svcAction("restart", unit),
        close: false
      },
      {
        label: enabled ? "Disable" : "Enable",
        danger: !enabled,
        close: false,
        onClick: () => svcAction(enabled ? "disable" : "enable", unit)
      },
      { label: "Close", primary: true }
    ];

    showModal({
      title: `Service ${escapeHtml(unit)}`,
      bodyHtml: `
        <div class="service-status-row">
          <span class="status-chip ${statusClass}">${escapeHtml(det.ActiveState || 'unknown')}</span>
          <span class="status-chip ${enabled ? 'service-enabled' : 'service-disabled'}">${escapeHtml(det.UnitFileState || 'unknown')}</span>
        </div>
        ${metricsHtml}
        <div class="section-title">Unit Details</div>
        <div class="detail-list modern-list">${detailsHtml}</div>
        <div class="section-title">Recent Logs</div>
        <div class="svc-modal-logs">${logsHtml}</div>
      `,
      actions: actionButtons
    });
  } catch (e) {
    showModal({
      title: `Service ${escapeHtml(unit)}`,
      bodyHtml: `<div class="text-red">${escapeHtml(e.message)}</div>`,
      actions: [{ label: "Close", primary: true }]
    });
  }
};

window.svcAction = async (action, unit) => {
  if (!unit) {
    showModal({ title: "Error", bodyHtml: "<div class='text-red'>No service selected</div>", actions: [{ label: "Close", primary: true }] });
    return;
  }
  
  const niceLabel = action.charAt(0).toUpperCase() + action.slice(1);
  const ok = await confirmModal({
    title: `${niceLabel} Service`,
    bodyHtml: `<div class="text-dim">Are you sure you want to <strong>${escapeHtml(action)}</strong> <span class="mono">${escapeHtml(unit)}</span>?</div>`,
    confirmText: niceLabel,
    danger: action === "stop" || action === "disable" || action === "restart"
  });
  if (!ok) return;
  
  try {
    const r = await fetch(`/api/services/${action}/${unit}`, { method: "POST" });
    const d = await r.json();
    
    if (!r.ok || !d.ok) {
      showModal({ 
        title: `${niceLabel} Failed`, 
        bodyHtml: `<div class="text-red mono">${escapeHtml(d.error || d.out || 'Unknown error')}</div>`, 
        actions: [{ label: 'Close', primary: true }] 
      });
      return;
    }
    
    showModal({ 
      title: `${niceLabel} Success`, 
      bodyHtml: `<div class="text-green">Service ${escapeHtml(action)}ed successfully</div>`, 
      actions: [{ label: 'Close', primary: true }] 
    });
    
    const cached = DATA["/api/services"];
    if (cached) updateServices(cached);
    if (selectedServiceUnit === unit) {
      setTimeout(() => window.showServiceModal(unit), 600);
    }
  } catch (e) {
    showModal({ 
      title: `${niceLabel} Failed`, 
      bodyHtml: `<div class="text-red mono">${escapeHtml(e.message || String(e))}</div>`, 
      actions: [{ label: 'Close', primary: true }] 
    });
  }
};

function updateSysInfo(d) {
  const webUser = d.web_user || "Unknown";
  const userSection = `
    <div style="background:rgba(99,102,241,.08);border:1px solid rgba(99,102,241,.3);border-radius:10px;padding:12px;margin-bottom:12px">
      <div style="font-size:.75rem;color:var(--text-3);font-weight:700;letter-spacing:.5px;margin-bottom:6px">CURRENT SESSION</div>
      <div style="display:flex;align-items:center;gap:12px">
        <div style="width:40px;height:40px;background:linear-gradient(135deg,var(--primary),var(--secondary));border-radius:8px;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700">${webUser.charAt(0).toUpperCase()}</div>
        <div><div style="font-weight:700;color:var(--text-1);font-size:.95rem">${webUser}</div><div style="color:var(--text-3);font-size:.7rem;font-family:'JetBrains Mono',monospace">${d.hostname} · ${new Date().toLocaleString()}</div></div>
      </div>
    </div>`;
  const sysInfo = [
    ["Hostname", d.hostname], ["OS", d.os], ["Kernel", d.kernel], ["Arch", d.arch], ["Processor", d.proc], ["Cores (P/L)", d.phys + "/" + d.logical],
    ["Max Freq", d.freq_max], ["RAM", d.ram], ["Swap", d.swap], ["Python", d.py], ["Uptime", d.uptime], ["Boot Time", d.boot]
  ];
  const healthInfo = [
    ["Active Processes", d.pid_count], ["Kernel Modules", d.kern_mods], ["Installed Packages", d.pkg_count], ["Open Ports", d.open_ports],
    ["Firewall Rules", d.fw_rules], ["Kernel Errors", d.dmesg_errs], ["File Descriptors", d.fds], ["Battery", d.battery ? d.battery.pct + "% " + (d.battery.plug ? "⚡" : "🔋") : "N/A"]
  ];
  const sysInfoHtml = sysInfo.map(([k, v]) => `<div class="dl-row"><span class="dl-k">${k}</span><span class="dl-v">${v}</span></div>`).join("");
  const healthHtml = healthInfo.map(([k, v]) => `<div class="dl-row"><span class="dl-k">${k}</span><span class="dl-v">${v}</span></div>`).join("");
  document.getElementById("sys-info").innerHTML = userSection + `<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px"><div><div style="font-size:.75rem;color:var(--text-3);font-weight:700;letter-spacing:.5px;margin-bottom:8px">SYSTEM INFO</div>${sysInfoHtml}</div><div><div style="font-size:.75rem;color:var(--text-3);font-weight:700;letter-spacing:.5px;margin-bottom:8px">SYSTEM HEALTH</div>${healthHtml}</div></div>`;
  let usersHtml = `<div style="margin-bottom:8px;font-size:.75rem;color:var(--text-3);font-weight:700;letter-spacing:.5px">${(d.logged_users || []).length > 0 ? "LOGGED IN USERS (" + d.logged_users.length + ")" : "NO ACTIVE SHELL SESSIONS"}</div>`;
  if ((d.logged_users || []).length > 0) {
    (d.logged_users || []).forEach((u) => {
      usersHtml += `<div style="background:rgba(99,102,241,.05);border:1px solid var(--border);border-radius:6px;padding:8px;margin-bottom:6px"><div style="display:flex;justify-content:space-between;align-items:center"><div><div style="font-weight:700;color:var(--text-1);font-size:.82rem">${u.name}</div><div style="color:var(--text-3);font-size:.7rem;font-family:'JetBrains Mono',monospace">${u.terminal} @ ${u.host}</div></div><div style="text-align:right;font-size:.7rem;color:var(--text-3)"><div>${u.started}</div></div></div></div>`;
    });
  } else {
    usersHtml += '<span class="text-dim">Only the web session is active right now</span>';
  }
  document.getElementById("sys-users").innerHTML = usersHtml;
}

function initLogs() {
  document.getElementById("logBtnApp").addEventListener("click", () => switchLog("app"));
  document.getElementById("logBtnKernel").addEventListener("click", () => switchLog("kernel"));
  const link = document.querySelector('[data-tab="logs"]');
  const once = () => { startLog("app"); link.removeEventListener("click", once); };
  link.addEventListener("click", once);
}

function clearLogs() {
  const disp = document.getElementById("log-out");
  disp.innerHTML = '<span class="text-dim">Clearing logs…</span>';
  fetch("/api/logs/clear", { method: "POST" })
    .then((r) => r.json())
    .then((d) => {
      if (d.ok) {
        disp.innerHTML = '<span class="text-dim">Logs cleared.</span>';
      } else {
        disp.innerHTML = '<span class="text-dim">Unable to clear logs.</span>';
      }
      setTimeout(() => { disp.innerHTML = ""; }, 700);
    })
    .catch(() => {
      disp.innerHTML = '<span class="text-dim">Unable to clear logs.</span>';
      setTimeout(() => { disp.innerHTML = ""; }, 1200);
    });
}

function switchLog(s) {
  document.getElementById("logBtnApp").classList.toggle("active", s === "app");
  document.getElementById("logBtnKernel").classList.toggle("active", s === "kernel");
  document.getElementById("log-out").innerHTML = "";
  startLog(s);
}

function startLog(s) {
  if (logStream) {
    logStream.close();
    logStream = null;
  }
  logSource = s;
  const url = s === "app" ? "/api/logs/stream" : "/api/logs/kernel/stream";
  const disp = document.getElementById("log-out");
  logStream = new EventSource(url);
  logStream.onmessage = (e) => {
    try {
      const d = JSON.parse(e.data);
      if (!d.line) return;
      const el = document.createElement("div");
      el.className = "log-line" + (d.src === "kernel" ? " kernel" : "");
      el.textContent = d.line;
      disp.appendChild(el);
      if (disp.childNodes.length > 600) disp.removeChild(disp.firstChild);
      disp.scrollTop = disp.scrollHeight;
    } catch (ex) {}
  };
  logStream.onerror = () => {
    logStream.close();
    logStream = null;
    setTimeout(() => startLog(logSource), 3000);
  };
}

let termTabCount = 1;

window.addTermTab = () => {
  termTabCount++;
  const id = String(termTabCount);
  const bar = document.getElementById("term-tabs-bar");
  const container = document.getElementById("term-frames-container");
  const addBtn = bar.querySelector(".term-add-tab");

  const tab = document.createElement("div");
  tab.className = "term-tab";
  tab.dataset.id = id;
  tab.onclick = () => switchTermTab(id);
  tab.innerHTML = `
    <span class="term-tab-title">Terminal ${id}</span>
    <span class="term-tab-close" onclick="closeTermTab(event, '${id}')">✕</span>
  `;
  bar.insertBefore(tab, addBtn);

  const wrap = document.createElement("div");
  wrap.className = "term-frame-wrap";
  wrap.id = `term-frame-${id}`;
  const host = window.location.hostname;
  wrap.innerHTML = `<iframe src="http://${host}:7681"></iframe>`;
  container.appendChild(wrap);

  switchTermTab(id);
};

window.switchTermTab = (id) => {
  document.querySelectorAll(".term-tab").forEach(t => t.classList.remove("active"));
  document.querySelectorAll(".term-frame-wrap").forEach(f => f.classList.remove("active"));

  const tab = document.querySelector(`.term-tab[data-id="${id}"]`);
  const frame = document.getElementById(`term-frame-${id}`);
  if (tab) tab.classList.add("active");
  if (frame) frame.classList.add("active");
};

window.closeTermTab = (e, id) => {
  e.stopPropagation();
  const tabs = document.querySelectorAll(".term-tab");
  if (tabs.length <= 1) return;

  const tab = document.querySelector(`.term-tab[data-id="${id}"]`);
  const frame = document.getElementById(`term-frame-${id}`);
  
  const wasActive = tab.classList.contains("active");
  tab.remove();
  frame.remove();

  if (wasActive) {
    const remaining = document.querySelectorAll(".term-tab");
    if (remaining.length) {
      switchTermTab(remaining[remaining.length - 1].dataset.id);
    }
  }
};

/* CONNECTIONS LOGIC */
function updateConnections(data) {
  if (data.error) return;
  const q = (document.getElementById("conn-q")?.value || "").toLowerCase();
  const filtered = data.filter(c => 
    c.laddr.toLowerCase().includes(q) || 
    c.raddr.toLowerCase().includes(q) || 
    String(c.pid).includes(q) || 
    c.pname.toLowerCase().includes(q)
  );

  const tb = document.getElementById("conn-tb");
  if (!tb) return;
  tb.innerHTML = filtered.map(c => `
    <tr>
      <td><span class="status-chip" style="background:var(--primary-glow);color:var(--primary)">${escapeHtml(c.type)}</span></td>
      <td class="mono">${escapeHtml(c.laddr)}</td>
      <td class="mono">${escapeHtml(c.raddr)}</td>
      <td>${c.status !== "NONE" ? `<span class="status-chip ok">${escapeHtml(c.status)}</span>` : `<span class="text-dim">NONE</span>`}</td>
      <td class="mono">${escapeHtml(c.pid)}</td>
      <td style="font-weight:600;color:var(--primary)">${escapeHtml(c.pname)}</td>
    </tr>
  `).join("");
}

/* PACKAGES LOGIC */
let currentPkgView = 'installed';
window.togglePkgView = (view) => {
  currentPkgView = view;
  document.getElementById("pkg-btn-installed").classList.toggle("active", view === "installed");
  document.getElementById("pkg-btn-upgradable").classList.toggle("active", view === "upgradable");
  const d = DATA["/api/packages"];
  if (d) updatePackages(d);
};

function updatePackages(data) {
  if (data.error) return;
  const q = (document.getElementById("pkg-q")?.value || "").toLowerCase();
  
  const upgBadge = document.getElementById("pkg-upg-badge");
  if (upgBadge) {
    upgBadge.textContent = data.upgradable?.length || 0;
    upgBadge.style.background = (data.upgradable?.length > 0) ? "var(--red)" : "var(--primary)";
  }

  const list = currentPkgView === 'installed' ? (data.installed || []) : (data.upgradable || []);
  const filtered = list.filter(p => p.name.toLowerCase().includes(q));

  const tb = document.getElementById("pkg-tb");
  const head = document.getElementById("pkg-head");
  if (!tb || !head) return;

  if (currentPkgView === 'installed') {
    head.innerHTML = `<th>Package</th><th>Version</th><th>Architecture</th>`;
    tb.innerHTML = filtered.map(p => `
      <tr>
        <td style="font-weight:600;color:var(--text-1)">${escapeHtml(p.name)}</td>
        <td class="mono text-dim">${escapeHtml(p.version)}</td>
        <td class="text-dim">${escapeHtml(p.arch)}</td>
      </tr>
    `).join("");
  } else {
    head.innerHTML = `<th>Package</th><th>New Version</th><th>Raw Info</th>`;
    tb.innerHTML = filtered.map(p => `
      <tr>
        <td style="font-weight:600;color:var(--primary)">${escapeHtml(p.name)}</td>
        <td class="mono" style="color:var(--green)">${escapeHtml(p.new_version)}</td>
        <td class="mono text-dim" style="font-size:0.75rem">${escapeHtml(p.raw)}</td>
      </tr>
    `).join("");
  }
}

/* BACKGROUND ANIMATION */
function initBackgroundAnimation() {
  const canvas = document.getElementById('bg-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  let width, height;
  let particles = [];
  const maxParticles = 60;
  let mouse = { x: null, y: null };

  function resize() {
    width = canvas.width = window.innerWidth;
    height = canvas.height = window.innerHeight;
  }
  window.addEventListener('resize', resize);
  resize();

  window.addEventListener('mousemove', (e) => {
    mouse.x = e.clientX;
    mouse.y = e.clientY;
  });
  window.addEventListener('mouseout', () => {
    mouse.x = null;
    mouse.y = null;
  });

  class Particle {
    constructor() {
      this.x = Math.random() * width;
      this.y = Math.random() * height;
      this.vx = (Math.random() - 0.5) * 0.5;
      this.vy = (Math.random() - 0.5) * 0.5;
      this.radius = Math.random() * 2 + 1;
    }
    update() {
      this.x += this.vx;
      this.y += this.vy;
      if (this.x < 0 || this.x > width) this.vx *= -1;
      if (this.y < 0 || this.y > height) this.vy *= -1;
    }
    draw() {
      ctx.beginPath();
      ctx.arc(this.x, this.y, this.radius, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(129, 140, 248, 0.5)';
      ctx.fill();
    }
  }

  for (let i = 0; i < maxParticles; i++) {
    particles.push(new Particle());
  }

  function animate() {
    ctx.clearRect(0, 0, width, height);
    
    // update
    for (let i = 0; i < particles.length; i++) {
      particles[i].update();
      particles[i].draw();
      
      // connect
      for (let j = i + 1; j < particles.length; j++) {
        const dx = particles[i].x - particles[j].x;
        const dy = particles[i].y - particles[j].y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        
        if (dist < 150) {
          ctx.beginPath();
          ctx.strokeStyle = `rgba(129, 140, 248, ${0.15 - dist/1000})`;
          ctx.lineWidth = 1;
          ctx.moveTo(particles[i].x, particles[i].y);
          ctx.lineTo(particles[j].x, particles[j].y);
          ctx.stroke();
        }
      }
      
      // connect to mouse
      if (mouse.x != null) {
        const dx = particles[i].x - mouse.x;
        const dy = particles[i].y - mouse.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < 200) {
          ctx.beginPath();
          ctx.strokeStyle = `rgba(56, 189, 248, ${0.2 - dist/1000})`;
          ctx.lineWidth = 1.5;
          ctx.moveTo(particles[i].x, particles[i].y);
          ctx.lineTo(mouse.x, mouse.y);
          ctx.stroke();
        }
      }
    }
    requestAnimationFrame(animate);
  }
  animate();
}
