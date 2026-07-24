"use strict";

let currentPath = "/root";
let feSelected = [];
let feCurrentFile = null;
let currentView = "list"; // 'list' or 'grid'
let feCache = {};

function escapeHtml(text) {
  const map = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" };
  return String(text ?? "").replace(/[&<>"']/g, (m) => map[m]);
}

function feToggleView() {
  currentView = currentView === "list" ? "grid" : "list";
  const content = document.getElementById("fe-content");
  const btn = document.getElementById("fe-view-toggle");
  if (currentView === "list") {
    content.classList.remove("grid-view");
    content.classList.add("list-view");
    document.getElementById("fe-table").style.display = "table";
    document.getElementById("fe-grid").style.display = "none";
    btn.textContent = "🔲";
  } else {
    content.classList.remove("list-view");
    content.classList.add("grid-view");
    document.getElementById("fe-table").style.display = "none";
    document.getElementById("fe-grid").style.display = "grid";
    btn.textContent = "☰";
  }
  feLoad();
}

function updateBreadcrumbs() {
  const container = document.getElementById("fe-breadcrumbs");
  if (!container) return;
  const parts = currentPath.split("/").filter(Boolean);
  let html = `<span class="fe-breadcrumb-item" onclick="feNavigate('/')">/</span>`;
  let path = "";
  parts.forEach((p, i) => {
    path += "/" + p;
    html += `<span class="fe-breadcrumb-sep">/</span><span class="fe-breadcrumb-item" onclick="feNavigate('${path}')">${escapeHtml(p)}</span>`;
  });
  container.innerHTML = html;
}

function feNavigate(target) {
  if (target === "..") {
    currentPath = currentPath.replace(/\/[^/]*\/?$/, "") || "/";
  } else {
    currentPath = target;
  }
  feLoad();
}

function feLoad(force = false) {
  const cached = !force && feCache[currentPath];
  if (cached) {
    renderDirectory(cached);
    // Refresh in the background to keep cache current.
    fetchDirectory(currentPath, false);
    return;
  }
  fetchDirectory(currentPath, true);
}

function fetchDirectory(path, showSpinner) {
  if (showSpinner) showLoader(true);
  fetch("/api/files/list?path=" + encodeURIComponent(path))
    .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
    .then(({ ok, d }) => {
      if (showSpinner) showLoader(false);
      if (!ok || d.error) {
        if (showSpinner) alert(d.error || "Unable to load files");
        return;
      }
      if (currentPath !== path) return;
      currentPath = d.path;
      feCache[currentPath] = d;
      renderDirectory(d);
    })
    .catch((e) => {
      if (showSpinner) showLoader(false);
      if (showSpinner) alert("Error loading files: " + e.message);
    });
}

function renderDirectory(d) {
  const pathInput = document.getElementById("fe-path-input");
  if (pathInput) pathInput.value = currentPath;
  updateBreadcrumbs();
  const items = (d.items || []).sort((a, b) => {
    if (a.is_dir !== b.is_dir) return b.is_dir - a.is_dir;
    return a.name.localeCompare(b.name);
  });
  renderFiles(items);
  feUpdateButtons();
  feClosePreview();
}

document.addEventListener("DOMContentLoaded", () => {
  const pathInput = document.getElementById("fe-path-input");
  if (pathInput) {
    pathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        feNavigate(pathInput.value.trim());
      }
    });
  }
});

function renderFiles(items) {
  const tbody = document.getElementById("fe-body");
  const grid = document.getElementById("fe-grid");
  
  // List View
  tbody.innerHTML = items.map((it) => {
    const size = it.is_dir ? "—" : (it.size >= 1024 * 1024 ? (it.size / (1024 * 1024)).toFixed(1) + " MB" : (it.size / 1024).toFixed(1) + " KB");
    return `<tr data-path="${escapeHtml(it.path)}" data-is-dir="${it.is_dir}" data-name="${escapeHtml(it.name)}" data-size="${size}" data-date="${escapeHtml(it.modified)}" class="fe-item">
      <td><input type="checkbox" class="fe-chk" data-path="${escapeHtml(it.path)}" onchange="feUpdateButtons()"></td>
      <td onclick="handleItemClick(event, '${escapeHtml(it.path)}', ${it.is_dir})">
        <span class="fe-icon">${it.is_dir ? "📁" : "📄"}</span> ${escapeHtml(it.name)}
      </td>
      <td class="text-dim">${size}</td>
      <td class="text-dim">${escapeHtml(it.modified)}</td>
      <td class="mono text-dim" style="font-size:.7rem">${escapeHtml(it.perms)}</td>
    </tr>`;
  }).join("");

  // Grid View
  grid.innerHTML = items.map((it) => {
    const icon = it.is_dir ? "📁" : "📄";
    return `<div class="fe-grid-item fe-item" data-path="${escapeHtml(it.path)}" data-is-dir="${it.is_dir}" data-name="${escapeHtml(it.name)}" 
                 onclick="handleItemClick(event, '${escapeHtml(it.path)}', ${it.is_dir})"
                 oncontextmenu="handleContextMenu(event, '${escapeHtml(it.path)}', '${escapeHtml(it.name)}', ${it.is_dir})">
      <div class="fe-grid-icon">${icon}</div>
      <div class="fe-grid-name">${escapeHtml(it.name)}</div>
    </div>`;
  }).join("");

  attachFileExplorerEvents();
}

function handleItemClick(e, path, isDir) {
  if (e.ctrlKey || e.metaKey) {
    return;
  }
  
  // Update UI selection
  document.querySelectorAll(".fe-item").forEach(el => el.classList.remove("selected"));
  const target = e.currentTarget.closest(".fe-item");
  if (target) target.classList.add("selected");

  // Single-click navigation for directories
  if (isDir) {
    feNavigate(path);
    feCloseSidebar();
    return;
  }

  // Show preview for files
  const data = target.dataset;
  feShowPreview(data.path, data.name, data.size, data.date, data.isDir === "true");
}

function feToggleSidebar(e) {
  if (e) e.stopPropagation();
  const sb = document.getElementById("fe-sidebar");
  sb.classList.toggle("active");
  
  if (sb.classList.contains("active")) {
    document.addEventListener("click", feOutsideClick);
  }
}

function feCloseSidebar() {
  const sb = document.getElementById("fe-sidebar");
  if (sb) sb.classList.remove("active");
  document.removeEventListener("click", feOutsideClick);
}

function feOutsideClick(e) {
  const sb = document.getElementById("fe-sidebar");
  if (sb && !sb.contains(e.target) && !e.target.closest('button[onclick="feToggleSidebar()"]')) {
    feCloseSidebar();
  }
}

function feShowPreview(path, name, size, date, isDir) {
  const panel = document.getElementById("fe-preview-panel");
  const empty = document.getElementById("fe-preview-empty");
  const content = document.getElementById("fe-preview-content");
  
  if (panel) panel.classList.add("active");
  if (empty) empty.style.display = "none";
  if (content) content.style.display = "flex";
  
  const nameEl = document.getElementById("fe-preview-name");
  const sizeEl = document.getElementById("fe-preview-size");
  const dateEl = document.getElementById("fe-preview-date");
  const pathEl = document.getElementById("fe-preview-path");
  const visualEl = document.getElementById("fe-preview-visual");

  if (nameEl) nameEl.textContent = name;
  if (sizeEl) sizeEl.textContent = size || "-";
  if (dateEl) dateEl.textContent = date || "-";
  if (pathEl) pathEl.textContent = path;
  if (visualEl) visualEl.textContent = isDir ? "📁" : "📄";
  
  const editBtn = document.getElementById("fe-preview-edit-btn");
  if (editBtn) editBtn.style.display = isDir ? "none" : "block";
  
  feCurrentFile = path;
}

function feClosePreview() {
  const panel = document.getElementById("fe-preview-panel");
  const empty = document.getElementById("fe-preview-empty");
  const content = document.getElementById("fe-preview-content");
  
  if (panel) panel.classList.remove("active");
  if (empty) empty.style.display = "flex";
  if (content) content.style.display = "none";
  feCurrentFile = null;
}

function attachFileExplorerEvents() {
  document.querySelectorAll(".fe-item").forEach((el) => {
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const path = el.dataset.path;
      const name = el.dataset.name;
      const isDir = el.dataset.isDir === "true";
      feShowContextMenu(e.clientX, e.clientY, path, name, isDir);
    });
  });
}

function feShowContextMenu(x, y, path, name, isDir) {
  const menu = document.getElementById("fe-context-menu");
  menu.innerHTML = "";
  
  const addItem = (label, icon, fn, color) => {
    const item = document.createElement("div");
    item.className = "context-item";
    item.innerHTML = `<i>${icon}</i> ${label}`;
    if (color) item.style.color = color;
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      menu.style.display = "none";
      fn();
    });
    menu.appendChild(item);
  };

  addItem(isDir ? "Open" : "Edit", isDir ? "📂" : "✏️", () => isDir ? feNavigate(path) : feRead(path));
  addItem("Download", "⬇️", () => feDownload(path));
  addItem("Rename", "📝", () => feRename(path));
  addItem("Delete", "🗑️", () => feDeleteOne(path, name), "var(--red)");
  
  menu.style.display = "block";
  menu.style.position = "fixed";
  menu.style.left = x + "px";
  menu.style.top = y + "px";

  const closeMenu = () => {
    menu.style.display = "none";
    document.removeEventListener("click", closeMenu);
  };
  setTimeout(() => document.addEventListener("click", closeMenu), 10);
}

function showLoader(show, action = "PROCESSING", pct = "0%") {
  const loader = document.getElementById("fe-loader");
  const actionEl = document.getElementById("fe-loader-action");
  const pctEl = document.getElementById("fe-loader-pct");
  
  if (loader) loader.style.display = show ? "flex" : "none";
  if (actionEl) actionEl.textContent = action;
  if (pctEl) pctEl.textContent = pct;
}

function feUpload() {
  const input = document.getElementById("fe-file-input");
  input.onchange = function() {
    const files = this.files;
    if (!files.length) return;
    
    showLoader(true, "UPLOADING", "0%");
    let done = 0;
    
    const uploadNext = () => {
      if (done >= files.length) {
        showLoader(false);
        feLoad(true);
        return;
      }
      
      const file = files[done];
      const formData = new FormData();
      formData.append("file", file);
      formData.append("dest", currentPath);
      formData.append("relative_path", file.name);
      
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/files/upload", true);
      
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          const filePct = Math.round((e.loaded / e.total) * 100);
          const totalPct = Math.round(((done + (e.loaded / e.total)) / files.length) * 100);
          showLoader(true, `UPLOADING (${done+1}/${files.length})`, totalPct + "%");
        }
      };
      
      xhr.onload = () => {
        done++;
        uploadNext();
      };
      
      xhr.onerror = () => {
        done++;
        uploadNext();
      };
      
      xhr.send(formData);
    };
    
    uploadNext();
  };
  input.click();
}

function feRead(path) {
  showLoader(true);
  fetch("/api/files/read?path=" + encodeURIComponent(path))
    .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
    .then(({ ok, d }) => {
      showLoader(false);
      if (!ok || d.error) return alert(d.error || "Unable to open file");
      feShowEditor(path, d.content);
    })
    .catch((e) => {
      showLoader(false);
      alert("Error reading file: " + e.message);
    });
}

function feShowEditor(path, content) {
  const modal = document.getElementById("fe-editor-modal");
  const editor = document.getElementById("fe-editor");
  const title = document.getElementById("fe-editor-title");
  
  feCurrentFile = path;
  title.textContent = "Editing: " + path.split("/").pop();
  editor.value = content;
  modal.classList.remove("so-modal-hidden");
}

function feCloseEditor() {
  document.getElementById("fe-editor-modal").classList.add("so-modal-hidden");
}

function feSave() {
  if (!feCurrentFile) return;
  const content = document.getElementById("fe-editor").value;
  showLoader(true);
  fetch("/api/files/write", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: feCurrentFile, content })
  })
    .then((r) => r.json())
    .then((d) => {
      showLoader(false);
      if (d.ok) {
        alert("File saved successfully");
        feCloseEditor();
        feLoad(true);
      } else {
        alert("Error: " + d.error);
      }
    });
}

function feNewDir() {
  const name = prompt("Enter new folder name:");
  if (!name) return;
  const path = currentPath.endsWith("/") ? currentPath + name : currentPath + "/" + name;
  fetch("/api/files/mkdir", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path })
  })
    .then((r) => r.json())
    .then((d) => { if (d.ok) feLoad(true); else alert("Error: " + d.error); });
}

function feRename(path) {
  const oldName = path.split("/").pop();
  const newName = prompt("New name:", oldName);
  if (!newName || newName === oldName) return;
  const newPath = path.substring(0, path.lastIndexOf("/")) + "/" + newName;
  fetch("/api/files/rename", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ src: path, dst: newPath })
  })
    .then((r) => r.json())
    .then((d) => { if (d.ok) feLoad(true); else alert("Error: " + d.error); });
}

function feDeleteOne(path, name) {
  if (!confirm(`Delete "${name}"?`)) return;
  fetch("/api/files/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ paths: [path] })
  })
    .then((r) => r.json())
    .then(() => feLoad(true));
}

function feDeleteSelected() {
  if (!feSelected.length || !confirm(`Delete ${feSelected.length} items?`)) return;
  fetch("/api/files/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ paths: feSelected })
  })
    .then((r) => r.json())
    .then(() => feLoad(true));
}

function feDownload(path) {
  const link = document.createElement("a");
  link.href = "/api/files/download?path=" + encodeURIComponent(path);
  link.download = true;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

function feUpdateButtons() {
  feSelected = [...document.querySelectorAll(".fe-chk:checked")].map((c) => c.dataset.path);
  const delBtn = document.getElementById("fe-del-btn");
  if (delBtn) delBtn.disabled = feSelected.length === 0;
}

function feSearch() {
  const q = document.getElementById("fe-search").value.trim();
  if (!q) {
    feLoad();
    return;
  }
  showLoader(true);
  fetch(`/api/files/search?root=${encodeURIComponent(currentPath)}&q=${encodeURIComponent(q)}`)
    .then((r) => r.json())
    .then((items) => {
      showLoader(false);
      renderFiles(items.map(it => ({ ...it, modified: "Search Match", perms: "-", size: 0 })));
    })
    .catch((e) => {
      showLoader(false);
      alert("Search failed: " + e.message);
    });
}

// MODAL FUNCTIONS FOR FILE EXPLORER
function feToggleSortMenu() {
  const modal = document.getElementById("fe-sort-modal");
  if (modal) {
    modal.classList.toggle("so-modal-hidden");
  }
}

function feCloseSortMenu() {
  const modal = document.getElementById("fe-sort-modal");
  if (modal) {
    modal.classList.add("so-modal-hidden");
  }
}

function feSortBy(sortType) {
  // Implementation: Sort files by selected criteria
  feCloseSortMenu();
  // This would be expanded with actual sorting logic
  console.log("Sorting by:", sortType);
  feLoad();
}

function feToggleFilterModal() {
  const modal = document.getElementById("fe-filter-modal");
  if (modal) {
    modal.classList.toggle("so-modal-hidden");
  }
}

function feApplyFilter() {
  const pattern = document.getElementById("fe-filter-pattern")?.value || "";
  const showHidden = document.getElementById("fe-show-hidden")?.checked || false;
  const typeFilter = document.getElementById("fe-type-filter")?.value || "";
  
  // Implementation: Filter files based on criteria
  console.log("Applying filter:", { pattern, showHidden, typeFilter });
  // This would filter the displayed files
  feLoad();
}

function feTogglePropertiesModal() {
  const modal = document.getElementById("fe-properties-modal");
  if (modal) {
    modal.classList.toggle("so-modal-hidden");
  }
  if (!modal?.classList.contains("so-modal-hidden")) {
    updatePropertiesDisplay();
  }
}

function updatePropertiesDisplay() {
  // Get selected files count and stats
  const selected = document.querySelectorAll(".fe-chk:checked").length;
  const countEl = document.getElementById("fe-props-count");
  
  if (countEl) {
    countEl.textContent = selected + " item" + (selected !== 1 ? "s" : "");
  }
  
  // Calculate totals (simplified)
  let totalSize = 0;
  let folders = 0;
  let files = 0;
  
  document.querySelectorAll(".fe-chk:checked").forEach((c) => {
    const row = c.closest(".fe-item");
    if (row?.dataset.isDir === "true") {
      folders++;
    } else {
      files++;
    }
  });
  
  document.getElementById("fe-props-folders").textContent = folders;
  document.getElementById("fe-props-files").textContent = files;
}

function feApplyPermissions() {
  const perms = document.getElementById("fe-new-perms")?.value;
  if (!perms) {
    alert("Please enter permissions (e.g., 755)");
    return;
  }
  
  // Implementation: Apply permissions to selected files
  console.log("Applying permissions:", perms);
  feTogglePropertiesModal();
}

function feToggleDeleteModal() {
  const modal = document.getElementById("fe-delete-modal");
  if (modal) {
    modal.classList.toggle("so-modal-hidden");
  }
  if (!modal?.classList.contains("so-modal-hidden")) {
    updateDeleteList();
  }
}

function updateDeleteList() {
  const deleteList = document.getElementById("fe-delete-list");
  const deleteCount = document.getElementById("fe-delete-count");
  const selected = document.querySelectorAll(".fe-chk:checked");
  
  if (deleteCount) {
    deleteCount.textContent = selected.length;
  }
  
  if (deleteList) {
    deleteList.innerHTML = Array.from(selected).map((c) => {
      const name = c.dataset.path || "Unknown";
      return `<div class="fe-delete-item">📄 ${escapeHtml(name)}</div>`;
    }).join("");
  }
}

function feConfirmDelete() {
  const selected = Array.from(document.querySelectorAll(".fe-chk:checked")).map(c => c.dataset.path);
  if (!selected.length) {
    alert("No files selected");
    return;
  }
  
  feDeleteSelected();
  feToggleDeleteModal();
}

// Global exposure
window.feNavigate = feNavigate;
window.feToggleView = feToggleView;
window.feUpload = feUpload;
window.feNewDir = feNewDir;
window.feDeleteSelected = feDeleteSelected;
window.feSave = feSave;
window.feCloseEditor = feCloseEditor;
window.feEditCurrent = () => feRead(feCurrentFile);
window.feDownloadCurrent = () => feDownload(feCurrentFile);
window.feClosePreview = feClosePreview;
window.feSearch = feSearch;
window.feToggleSidebar = feToggleSidebar;
window.feToggleSortMenu = feToggleSortMenu;
window.feCloseSortMenu = feCloseSortMenu;
window.feSortBy = feSortBy;
window.feToggleFilterModal = feToggleFilterModal;
window.feApplyFilter = feApplyFilter;
window.feTogglePropertiesModal = feTogglePropertiesModal;
window.feApplyPermissions = feApplyPermissions;
window.feToggleDeleteModal = feToggleDeleteModal;
window.feConfirmDelete = feConfirmDelete;

document.addEventListener("DOMContentLoaded", () => {
  const feLink = document.querySelector('[data-tab="files"]');
  if (feLink) {
    feLink.addEventListener("click", () => {
      setTimeout(feLoad, 50);
    });
  }
  
  const checkAll = document.getElementById("fe-check-all");
  if (checkAll) {
    checkAll.addEventListener("change", function() {
      document.querySelectorAll(".fe-chk").forEach((c) => { c.checked = this.checked; });
      feUpdateButtons();
    });
  }
});

