// Write with AI: the case study writer page.
//
// The page holds all the work (brief, plan, sections, images) and keeps a copy
// in localStorage, so a reload loses nothing. The server keeps no state:
// each step sends what it needs, and nothing is saved until "Save as draft".
(function () {
  "use strict";

  var configEl = document.getElementById("writer-config");
  var root = document.getElementById("writer");
  if (!configEl || !root) return;
  var config = JSON.parse(configEl.textContent);
  var storeKey = "substrukt-writer:" + config.app + ":" + config.schema;

  // ── State ──────────────────────────────────────────────────────────────
  function emptyState() {
    return {
      details: {},
      brief: "",
      plan: null,       // { title_options: [], fields: {}, sections: {} }
      title: "",
      fields: {},       // plan fields, as edited
      outlines: {},     // section outlines, as edited
      sections: {},     // section text, as edited
      images: [],       // [{ hash, filename, mime, size }]
      examples: [],
    };
  }

  var state = load();

  function load() {
    try {
      var saved = JSON.parse(localStorage.getItem(storeKey) || "null");
      if (saved && typeof saved === "object") return Object.assign(emptyState(), saved);
    } catch (e) { /* ignore a damaged copy */ }
    return emptyState();
  }

  var saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      try { localStorage.setItem(storeKey, JSON.stringify(state)); } catch (e) { /* full */ }
    }, 250);
  }

  // ── Helpers ────────────────────────────────────────────────────────────
  function $(sel, el) { return (el || root).querySelector(sel); }
  function $all(sel, el) { return Array.prototype.slice.call((el || root).querySelectorAll(sel)); }

  function h(tag, attrs, children) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === "text") el.textContent = v;
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    });
    (children || []).forEach(function (c) {
      if (c === null || c === undefined) return;
      el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return el;
  }

  var statusEl = $("[data-writer-status]");
  function status(message, kind) {
    if (!message) { statusEl.hidden = true; return; }
    statusEl.hidden = false;
    statusEl.textContent = message;
    statusEl.className = "wf-writer-status" + (kind ? " is-" + kind : "");
  }

  function errorMessage(res, body) {
    if (body && body.error) return body.error;
    if (res.status === 429) return "Too many requests. Wait a little and try again.";
    return "Something went wrong (" + res.status + ").";
  }

  // POST JSON, get JSON back.
  function postJSON(path, payload, signal) {
    return fetch(config.base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": config.csrf },
      body: JSON.stringify(payload),
      signal: signal,
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (body) {
        if (!res.ok) throw new Error(errorMessage(res, body));
        return body;
      });
    });
  }

  function postFile(path, file) {
    var form = new FormData();
    form.append("file", file);
    return fetch(config.base + path, {
      method: "POST",
      headers: { "X-CSRF-Token": config.csrf },
      body: form,
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (body) {
        if (!res.ok) throw new Error(errorMessage(res, body));
        return body;
      });
    });
  }

  function autosize(el) {
    el.style.height = "auto";
    el.style.height = Math.max(el.scrollHeight + 2, 60) + "px";
  }

  function fieldInput(info, value, onInput, opts) {
    opts = opts || {};
    var id = "writer-" + (opts.prefix || "f") + "-" + info.name;
    var input = info.multiline || opts.multiline
      ? h("textarea", { id: id, class: "wf-textarea wf-w-full", rows: opts.rows || 3 })
      : h("input", { id: id, type: "text", class: "wf-input wf-w-full" });
    input.value = value || "";
    input.addEventListener("input", function () {
      onInput(input.value);
      if (input.tagName === "TEXTAREA" && opts.autosize) autosize(input);
    });
    var field = h("div", { class: "wf-field" + (info.multiline || opts.wide ? " is-wide" : "") }, [
      h("label", { class: "wf-label", for: id, text: opts.label || info.title }),
      input,
      info.description && opts.hint !== false
        ? h("div", { class: "wf-field-hint", text: info.description }) : null,
    ]);
    if (opts.autosize && input.tagName === "TEXTAREA") requestAnimationFrame(function () { autosize(input); });
    return { field: field, input: input };
  }

  // Everything the model may use as fact: the detail fields and the notes.
  function briefPayload() {
    return { details: state.details, brief: state.brief };
  }

  // ── Step 1: brief ──────────────────────────────────────────────────────
  function initBrief() {
    var box = $("[data-writer-details]");
    box.innerHTML = "";
    config.details.forEach(function (info) {
      box.appendChild(fieldInput(info, state.details[info.name], function (v) {
        state.details[info.name] = v;
        save();
      }).field);
    });

    var brief = $("[data-writer-brief]");
    var count = $("[data-writer-brief-count]");
    brief.value = state.brief;
    function updateCount() {
      var n = brief.value.length;
      count.textContent = n ? n.toLocaleString() + " characters" : "";
    }
    updateCount();
    brief.addEventListener("input", function () {
      state.brief = brief.value;
      updateCount();
      save();
    });

    var drop = $("[data-writer-dropzone]");
    var fileInput = $("[data-writer-file]");
    function addFile(file) {
      if (!file) return;
      if (file.size > config.max_brief_mb * 1024 * 1024) {
        status(file.name + " is over " + config.max_brief_mb + " MB.", "error");
        return;
      }
      drop.classList.add("is-disabled");
      status("Reading " + file.name + "…", "busy");
      postFile("/brief", file).then(function (body) {
        var heading = "--- From " + body.filename + " ---";
        state.brief = (state.brief.trim() ? state.brief.trim() + "\n\n" : "") + heading + "\n" + body.text;
        brief.value = state.brief;
        updateCount();
        save();
        status(body.over_limit
          ? "Added " + body.filename + ". The notes are now very long; only the first part will be used."
          : "Added the text of " + body.filename + ".");
      }).catch(function (e) {
        status(e.message, "error");
      }).then(function () {
        drop.classList.remove("is-disabled");
        fileInput.value = "";
      });
    }
    fileInput.addEventListener("change", function () { addFile(fileInput.files[0]); });
    drop.addEventListener("dragover", function (e) { e.preventDefault(); drop.classList.add("is-dragover"); });
    drop.addEventListener("dragleave", function () { drop.classList.remove("is-dragover"); });
    drop.addEventListener("drop", function (e) {
      e.preventDefault();
      drop.classList.remove("is-dragover");
      addFile(e.dataTransfer.files[0]);
    });
  }

  // ── Start over ─────────────────────────────────────────────────────────
  var resetBtn = document.querySelector("[data-writer-reset]");
  if (resetBtn) {
    resetBtn.addEventListener("click", function () {
      if (!confirm("Clear the brief and everything written so far?")) return;
      clearTimeout(saveTimer);
      try { localStorage.removeItem(storeKey); } catch (e) { /* ignore */ }
      location.reload();
    });
  }

  // ── Start ──────────────────────────────────────────────────────────────
  initBrief();
})();
