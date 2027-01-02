// Write with AI: the draft page, where the case study is built.
//
// The composer (ai-launcher.js) leaves the brief in localStorage and opens
// this page. The page then runs every step by itself: facts from the brief,
// the plan, each section, image suggestions and the checks, and ends with a
// draft to read and save. Everything stays in localStorage, so a reload loses
// nothing. The server keeps no state, and nothing is saved until "Save as
// draft".
(function () {
  "use strict";

  var configEl = document.getElementById("writer-config");
  var root = document.getElementById("writer");
  if (!configEl || !root) return;
  var config = JSON.parse(configEl.textContent);
  var storeKey = "substrukt-writer:" + config.app + ":" + config.schema;

  var STEPS = ["facts", "plan", "write"]
    .concat(config.image_field ? ["images"] : [])
    .concat(["check", "ready"]);
  var STEP_LABELS = {
    facts: "Reading the brief", plan: "Planning", write: "Writing", images: "Finding images",
    check: "Checking", ready: "Ready",
  };

  // ── State ──────────────────────────────────────────────────────────────
  function emptyState() {
    return {
      job: null,        // "new" when the composer has just handed over a brief
      note: "",         // what the editor typed
      brief: "",        // the attached documents' text
      files: [],        // [{ name, kind }] as attached
      details: {},
      plan: null,       // { title_options: [], fields: {}, sections: {} }
      title: "",
      fields: {},
      outlines: {},
      sections: {},
      images: [],       // chosen: [{ hash, filename, mime, size }]
      suggestions: [],
      issues: null,
      examples: [],
      pipeline: null,   // { step, error }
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
  function saveNow() {
    clearTimeout(saveTimer);
    try { localStorage.setItem(storeKey, JSON.stringify(state)); } catch (e) { /* full */ }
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

  var controller = null; // aborts the request in flight when the editor stops

  function postJSON(path, payload) {
    controller = new AbortController();
    return fetch(config.base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": config.csrf },
      body: JSON.stringify(payload),
      signal: controller.signal,
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (body) {
        if (!res.ok) throw new Error(errorMessage(res, body));
        return body;
      });
    });
  }

  function autosize(el) {
    el.style.height = "auto";
    el.style.height = (el.scrollHeight + 2) + "px";
  }

  function fieldInfo(name) {
    var all = config.sections.concat(config.plan_fields, config.details,
      [config.title_field, config.quote_field, config.seo_title_field, config.seo_description_field]);
    return all.filter(function (f) { return f && f.name === name; })[0];
  }

  // Everything the model may use as fact.
  function briefPayload() {
    return { details: state.details, brief: state.brief, note: state.note };
  }
  function draftPayload() {
    return Object.assign(briefPayload(), { title: state.title, fields: state.fields, sections: state.sections });
  }

  function hasBrief() { return !!(state.note.trim() || state.brief.trim()); }

  // ── Progress rail ──────────────────────────────────────────────────────
  var running = false;
  var stopped = false;

  function renderRail() {
    var p = state.pipeline;
    var at = p ? STEPS.indexOf(p.step) : -1;
    $all("[data-step]").forEach(function (el) {
      var i = STEPS.indexOf(el.dataset.step);
      el.classList.toggle("is-done", at > i || (p && p.step === "ready"));
      el.classList.toggle("is-active", running && i === at);
      el.classList.toggle("is-error", !!(p && p.error && i === at));
    });
    var written = config.sections.filter(function (s) { return (state.sections[s.name] || "").trim(); }).length;
    $("[data-writer-write-count]").textContent = state.plan ? written + "/" + config.sections.length : "";
    $("[data-writer-stop]").hidden = !running;
    var canResume = !running && p && p.step !== "ready" && hasBrief();
    var resume = $("[data-writer-resume]");
    resume.hidden = !canResume;
    resume.textContent = p && p.error ? "Try again" : "Continue";
  }

  // ── Document ───────────────────────────────────────────────────────────
  var LIMITS = {};
  if (config.seo_title_field) LIMITS[config.seo_title_field.name] = 60;
  if (config.seo_description_field) LIMITS[config.seo_description_field.name] = 160;

  // The short fields the plan fills: plan fields, pull quote, search fields.
  function planFieldInfos() {
    var out = [];
    var seen = {};
    config.plan_fields
      .concat([config.quote_field, config.seo_title_field, config.seo_description_field])
      .forEach(function (info) {
        if (info && !seen[info.name]) { seen[info.name] = true; out.push(info); }
      });
    return out;
  }

  function prose(id, value, cls, placeholder, onInput) {
    var ta = h("textarea", { id: id, class: "wf-writer-prose " + (cls || ""), rows: 1, placeholder: placeholder || "" });
    ta.value = value || "";
    ta.addEventListener("input", function () { onInput(ta.value); autosize(ta); });
    requestAnimationFrame(function () { autosize(ta); });
    return ta;
  }

  function counter(input, limit) {
    var el = h("div", { class: "wf-writer-count" });
    function update() {
      var n = input.value.length;
      el.textContent = n + " / " + limit;
      el.classList.toggle("wf-writer-over", n > limit);
    }
    input.addEventListener("input", update);
    update();
    return el;
  }

  function emptyDoc() {
    var doc = $("[data-writer-doc]");
    doc.innerHTML = "";
    if (running || (state.pipeline && hasBrief())) {
      doc.appendChild(h("div", { class: "wf-writer-kicker", text: STEP_LABELS[(state.pipeline || {}).step] || "Starting" }));
      doc.appendChild(h("div", { class: "wf-skeleton title" }));
      ["92%", "86%", "40%"].forEach(function (w) { doc.appendChild(h("div", { class: "wf-skeleton line", style: "width:" + w })); });
      doc.appendChild(h("div", { class: "wf-skeleton block wf-mt-6" }));
      ["96%", "90%", "94%", "60%"].forEach(function (w) { doc.appendChild(h("div", { class: "wf-skeleton line", style: "width:" + w })); });
      return;
    }
    var start = h("div", { class: "wf-writer-doc-empty" }, [
      h("h2", { class: "wf-mt-0", text: "Start with a brief" }),
      h("p", { class: "wf-mt-0", text: "Send a brief with any documents and images, and the whole " +
        "draft is written here for you to read and adjust." }),
    ]);
    if ($("[data-writer-launch-config]")) {
      start.appendChild(h("div", {}, [
        h("button", { type: "button", class: "wf-btn primary", "data-writer-launch": true, text: "Write a brief" }),
      ]));
    }
    doc.appendChild(start);
  }

  function renderDoc() {
    if (!state.plan) { emptyDoc(); return; }
    var doc = $("[data-writer-doc]");
    doc.innerHTML = "";

    var brand = config.details.filter(function (d) { return d.name === (config.brand_field || ""); })[0];
    var kicker = (brand && state.details[brand.name]) || config.schema_title;
    doc.appendChild(h("div", { class: "wf-writer-kicker", text: kicker }));

    if (config.title_field) {
      var title = prose("writer-plan-" + config.title_field.name, state.title, "is-title", "Title", function (v) {
        state.title = v; save(); renderTitleOptions();
      });
      doc.appendChild(h("div", { class: "wf-writer-doc-field" }, [
        title, h("div", { class: "wf-writer-titles", "data-writer-titles": true }),
      ]));
      renderTitleOptions();
    }

    var multiline = 0;
    config.plan_fields.forEach(function (info, i) {
      var cls = /metric/i.test(info.name) ? "is-metrics"
        : i === 0 && !info.multiline ? "is-sub"
        : info.multiline && multiline++ === 0 ? "is-lead" : "";
      var ta = prose("writer-plan-" + info.name, state.fields[info.name], cls, info.title, function (v) {
        state.fields[info.name] = v; save();
      });
      doc.appendChild(h("div", { class: "wf-writer-doc-field" }, [
        h("div", { class: "wf-writer-doc-label", text: info.title }), ta,
      ]));
    });

    config.sections.forEach(function (info, i) { doc.appendChild(sectionBlock(info, i)); });

    if (config.quote_field) {
      var q = config.quote_field;
      doc.appendChild(h("div", { class: "wf-writer-section" }, [
        h("div", { class: "wf-writer-doc-label", text: q.title + " · word for word from the brief, or empty" }),
        prose("writer-plan-" + q.name, state.fields[q.name], "is-quote", "No quote in the brief", function (v) {
          state.fields[q.name] = v; save();
        }),
      ]));
    }

    var seo = [config.seo_title_field, config.seo_description_field].filter(Boolean);
    if (seo.length) {
      var box = h("details", { class: "wf-writer-seo" }, [h("summary", { text: "Search title and description" })]);
      seo.forEach(function (info) {
        var ta = prose("writer-plan-" + info.name, state.fields[info.name], "", info.title, function (v) {
          state.fields[info.name] = v; save();
        });
        box.appendChild(h("div", { class: "wf-writer-doc-field wf-mt-4" }, [
          h("div", { class: "wf-writer-doc-label", text: info.title }), ta, counter(ta, LIMITS[info.name]),
        ]));
      });
      doc.appendChild(box);
    }
  }

  function renderTitleOptions() {
    var box = $("[data-writer-titles]");
    if (!box || !state.plan) return;
    box.innerHTML = "";
    var others = (state.plan.title_options || []).filter(function (t) { return t !== state.title; });
    if (!others.length) return;
    box.appendChild(h("span", { class: "wf-writer-chips-label", text: "Other titles:" }));
    others.forEach(function (t) {
      box.appendChild(h("button", { type: "button", class: "wf-writer-chip", text: t, onclick: function () {
        state.title = t;
        var el = document.getElementById("writer-plan-" + config.title_field.name);
        el.value = t; autosize(el); save(); renderTitleOptions();
      } }));
    });
  }

  function sectionBlock(info, i) {
    var num = (i + 1 < 10 ? "0" : "") + (i + 1);
    var ta = prose("writer-section-" + info.name, state.sections[info.name], "", "Not written yet", function (v) {
      state.sections[info.name] = v; save(); renderRail();
    });
    var ask = h("input", { type: "text", class: "wf-input sm", placeholder: "Ask for a change, e.g. shorter, lead with the result" });
    ask.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); applyAsk(); }
    });
    function applyAsk() {
      if (!ask.value.trim()) { ask.focus(); return; }
      runSection(info.name, "revise", ask.value).then(function (ok) { if (ok) ask.value = ""; });
    }
    var outline = fieldOutline(info);
    return h("section", { class: "wf-writer-section", "data-section": info.name }, [
      h("div", { class: "wf-writer-section-head" }, [h("span", { class: "wf-writer-num", text: num }), h("span", { text: info.title })]),
      ta,
      h("span", { class: "wf-writer-cursor", "aria-hidden": "true" }),
      h("div", { class: "wf-writer-tools" }, [
        ask,
        h("button", { type: "button", class: "wf-btn sm", "data-act": "revise", text: "Apply", onclick: applyAsk }),
        h("button", { type: "button", class: "wf-btn sm ghost", "data-act": "write", text: "Rewrite",
          onclick: function () {
            if ((state.sections[info.name] || "").trim() && !confirm("Replace this section with a new version?")) return;
            runSection(info.name, "write");
          } }),
        h("button", { type: "button", class: "wf-btn sm ghost", "data-act": "continue", text: "Continue",
          onclick: function () { runSection(info.name, "continue"); } }),
        h("button", { type: "button", class: "wf-btn sm ghost", "data-act": "undo", text: "Undo",
          hidden: !(state.undo && info.name in state.undo),
          onclick: function () {
            var prev = (state.undo || {})[info.name];
            if (prev === undefined) return;
            delete state.undo[info.name];
            state.sections[info.name] = prev;
            ta.value = prev; autosize(ta);
            this.hidden = true;
            save(); renderRail();
          } }),
      ]),
      outline,
    ]);
  }

  function fieldOutline(info) {
    var ta = h("textarea", { class: "wf-textarea wf-w-full", rows: 3 });
    ta.value = state.outlines[info.name] || "";
    ta.addEventListener("input", function () { state.outlines[info.name] = ta.value; save(); });
    return h("details", { class: "wf-writer-outline" }, [h("summary", { text: "Outline" }), ta]);
  }

  // ── Facts ──────────────────────────────────────────────────────────────
  function renderFacts() {
    var box = $("[data-writer-details]");
    box.innerHTML = "";
    config.details.forEach(function (info) {
      var id = "writer-fact-" + info.name;
      var input = h("input", { id: id, type: "text", class: "wf-input" });
      input.value = state.details[info.name] || "";
      var missing = state.factsDone && !input.value.trim();
      var field = h("div", { class: "wf-field wf-writer-fact" + (missing ? " is-missing" : "") }, [
        h("label", { class: "wf-label", for: id, text: info.title }),
        input,
        missing ? h("div", { class: "wf-writer-fact-note", text: "Not in the brief" }) : null,
      ]);
      input.addEventListener("input", function () {
        state.details[info.name] = input.value; save();
        field.classList.remove("is-missing");
        var note = $(".wf-writer-fact-note", field);
        if (note) note.remove();
      });
      box.appendChild(field);
    });
  }

  function renderBrief() {
    var view = $("[data-writer-brief-view]");
    view.innerHTML = "";
    if (!hasBrief()) { view.textContent = "No brief yet."; return; }
    if (state.note.trim()) view.appendChild(h("div", { text: state.note.trim() }));
    var docs = (state.files || []).filter(function (f) { return f.kind === "doc"; });
    if (docs.length) {
      view.appendChild(h("div", { class: "wf-mt-3 wf-fg-faint", text: "Documents: " + docs.map(function (f) { return f.name; }).join(", ") }));
    } else if (state.brief.trim() && !state.note.trim()) {
      view.appendChild(h("div", { text: state.brief.trim().slice(0, 1200) }));
    }
    $("[data-writer-examples]").textContent = state.examples.length ? "House style from: " + state.examples.join(", ") : "";
  }

  // ── Writing a section ──────────────────────────────────────────────────
  // Reads a server-sent event stream, calling onEvent(name, data) for each.
  function readEvents(res, onEvent) {
    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var buf = "";
    function handle(block) {
      var name = "message", data = "";
      block.split("\n").forEach(function (line) {
        if (line.indexOf("event:") === 0) name = line.slice(6).trim();
        else if (line.indexOf("data:") === 0) data += line.slice(5).replace(/^ /, "");
      });
      if (data) onEvent(name, JSON.parse(data));
    }
    function pump() {
      return reader.read().then(function (r) {
        if (r.done) { if (buf.trim()) handle(buf); return; }
        buf += decoder.decode(r.value, { stream: true });
        var blocks = buf.split("\n\n");
        buf = blocks.pop();
        blocks.forEach(handle);
        return pump();
      });
    }
    return pump();
  }

  var streaming = null; // section name while one streams

  function lockSections(name) {
    streaming = name;
    $all(".wf-writer-section[data-section]").forEach(function (card) {
      var busy = name && card.dataset.section === name;
      $all("button[data-act]", card).forEach(function (b) { b.disabled = !!name; });
      var ta = $("textarea.wf-writer-prose", card);
      ta.readOnly = !!busy;
      ta.classList.toggle("is-streaming", !!busy);
    });
  }

  // Writes, continues or revises one section. Resolves to true when it
  // finished, false when it was stopped or failed.
  function runSection(name, mode, instruction) {
    if (streaming) return Promise.resolve(false);
    var card = $('.wf-writer-section[data-section="' + name + '"]');
    var ta = $("textarea.wf-writer-prose", card);
    var before = state.sections[name] || "";
    var base = mode === "continue" && before.trim() ? before : "";
    state.undo = state.undo || {};
    state.undo[name] = before;
    $("[data-act=undo]", card).hidden = false;

    controller = new AbortController();
    lockSections(name);
    if (!base) ta.value = "";
    var streamed = "";
    var finished = null;
    var info = fieldInfo(name);
    var standalone = !running;
    if (standalone) $("[data-writer-stop]").hidden = false;
    status((mode === "revise" ? "Revising " : "Writing ") + info.title + "…", "busy");
    if (!standalone) card.scrollIntoView({ behavior: "smooth", block: "nearest" });

    var payload = Object.assign(briefPayload(), {
      title: state.title, fields: state.fields, outlines: state.outlines,
      sections: state.sections, section: name, mode: mode, instruction: instruction || "",
    });
    return fetch(config.base + "/section", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": config.csrf },
      body: JSON.stringify(payload),
      signal: controller.signal,
    }).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return null; }).then(function (b) {
          throw new Error(errorMessage(res, b));
        });
      }
      return readEvents(res, function (event, data) {
        if (event === "delta") {
          streamed += data.text;
          ta.value = base + streamed;
          autosize(ta);
          state.sections[name] = ta.value;
          save();
        } else if (event === "done") {
          finished = data;
        } else if (event === "error") {
          throw new Error(data.error);
        }
      });
    }).then(function () {
      if (!finished) throw new Error("The connection dropped before the section finished. Nothing was changed.");
      ta.value = finished.text;
      autosize(ta);
      state.sections[name] = finished.text;
      save();
      ta.classList.remove("is-new"); void ta.offsetWidth; ta.classList.add("is-new");
      if (finished.cut_short) status(info.title + " hit the length limit. Edit it, or Continue.");
      else if (standalone) status(info.title + " written.");
      return true;
    }).catch(function (e) {
      if (e.name === "AbortError") {
        if (standalone) status("Stopped. The text so far is kept.");
        else if (mode !== "revise") { state.partial = name; save(); }
        return false;
      }
      ta.value = before;
      autosize(ta);
      state.sections[name] = before;
      save();
      if (standalone) { status(e.message, "error"); return false; }
      throw e;
    }).then(function (ok) {
      lockSections(null);
      if (standalone) $("[data-writer-stop]").hidden = true;
      renderRail();
      return ok;
    }, function (e) {
      lockSections(null);
      renderRail();
      throw e;
    });
  }

  // ── Images ─────────────────────────────────────────────────────────────
  function fileUrl(img) {
    return config.uploads_url + "/file/" + img.hash + "/" + encodeURIComponent(img.filename);
  }
  function isChosen(hash) { return state.images.some(function (i) { return i.hash === hash; }); }
  function choose(img) {
    if (isChosen(img.hash)) return;
    var ref = { hash: img.hash, filename: img.filename, mime: img.mime, size: img.size };
    state.images = config.image_multiple ? state.images.concat([ref]) : [ref];
    save(); renderImages();
  }
  function unchoose(hash) {
    state.images = state.images.filter(function (i) { return i.hash !== hash; });
    save(); renderImages();
  }

  function imageCard(img, extra, action) {
    return h("figure", { class: "wf-writer-image" + (isChosen(img.hash) ? " is-chosen" : "") }, [
      h("img", { src: fileUrl(img), alt: img.filename, loading: "lazy" }),
      h("figcaption", {}, [
        h("div", { class: "wf-t-xs wf-truncate", text: img.filename }),
        extra ? h("div", { class: "wf-t-xs wf-fg-muted", text: extra }) : null,
        action,
      ]),
    ]);
  }

  function renderImages() {
    var chosenBox = $("[data-writer-chosen]");
    if (!chosenBox) return;
    chosenBox.innerHTML = "";
    state.images.forEach(function (img, i) {
      chosenBox.appendChild(imageCard(img, i === 0 ? "Banner" : null, h("button", {
        type: "button", class: "wf-btn sm ghost", text: "Remove", onclick: function () { unchoose(img.hash); },
      })));
    });
    var box = $("[data-writer-suggestions]");
    box.innerHTML = "";
    (state.suggestions || []).filter(function (img) { return !isChosen(img.hash); }).forEach(function (img) {
      box.appendChild(imageCard(img, img.reason, h("button", {
        type: "button", class: "wf-btn sm", text: "Use", onclick: function () { choose(img); },
      })));
    });
  }

  function suggestImages() {
    var note = $("[data-writer-images-note]");
    return postJSON("/images", Object.assign(briefPayload(), {
      title: state.title, fields: state.fields, sections: state.sections,
    })).then(function (body) {
      state.suggestions = body.suggestions;
      save(); renderImages();
      var parts = [];
      if (!body.suggestions.length) parts.push("Nothing in the library fits this one.");
      if (body.described_now) parts.push(body.described_now + " new images described");
      if (body.undescribed_left) parts.push(body.undescribed_left + " still to describe: suggest again to include them");
      note.textContent = parts.join(" · ");
    });
  }

  function initImages() {
    var btn = $("[data-writer-suggest]");
    if (!btn) return;
    btn.addEventListener("click", function () {
      btn.disabled = true;
      status("Looking through the media library…", "busy");
      suggestImages().then(function () { status(""); }).catch(function (e) { status(e.message, "error"); })
        .then(function () { btn.disabled = false; });
    });
    var input = $("[data-writer-image-file]");
    input.addEventListener("change", function () {
      var file = input.files[0];
      if (!file) return;
      status("Uploading " + file.name + "…", "busy");
      var form = new FormData();
      form.append("file", file);
      fetch(config.uploads_url, { method: "POST", headers: { "X-CSRF-Token": config.csrf }, body: form })
        .then(function (res) {
          return res.json().catch(function () { return null; }).then(function (b) {
            if (!res.ok) throw new Error(errorMessage(res, b));
            return b;
          });
        })
        .then(function (img) { choose(img); status("Uploaded " + img.filename + "."); })
        .catch(function (e) { status(e.message, "error"); })
        .then(function () { input.value = ""; });
    });
    renderImages();
  }

  // ── Check ──────────────────────────────────────────────────────────────
  var KIND_LABELS = {
    banned_phrase: "Banned phrase", copied: "Copied", number: "Number not in brief",
    quote: "Quote not in brief", length: "Too long", language: "Language", fact: "Not in brief",
  };
  var KIND_TONE = { banned_phrase: "err", copied: "err", number: "err", quote: "err", fact: "err", length: "warn", language: "warn" };

  function fieldElement(name) {
    return document.getElementById("writer-section-" + name) || document.getElementById("writer-plan-" + name);
  }

  function showIssue(issue) {
    var el = fieldElement(issue.field);
    if (!el) return;
    var details = el.closest("details");
    if (details) details.open = true;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.focus();
    var at = el.value.indexOf(issue.text);
    if (at < 0) at = el.value.toLowerCase().indexOf(issue.text.toLowerCase());
    if (at >= 0) el.setSelectionRange(at, at + issue.text.length);
  }

  function renderIssues() {
    var box = $("[data-writer-issues]");
    var count = $("[data-writer-check-count]");
    box.innerHTML = "";
    var issues = state.issues;
    count.textContent = issues ? (issues.length ? issues.length + " to look at" : "all clear") : "";
    if (!issues) return;
    if (!issues.length) {
      box.appendChild(h("div", { class: "wf-alert ok" }, [h("div", { class: "wf-alert-bar" }), h("div", { text: "No problems found." })]));
      return;
    }
    issues.forEach(function (issue) {
      var info = fieldInfo(issue.field);
      box.appendChild(h("button", { type: "button", class: "wf-writer-issue", onclick: function () { showIssue(issue); } }, [
        h("span", { class: "wf-f wf-gap-2 wf-ai-c" }, [
          h("span", { class: "wf-tag " + (KIND_TONE[issue.kind] || ""), text: KIND_LABELS[issue.kind] || issue.kind }),
          h("span", { class: "wf-t-xs wf-fg-muted", text: info ? info.title : issue.field }),
        ]),
        h("q", { text: issue.text.length > 140 ? issue.text.slice(0, 140) + "…" : issue.text }),
        h("span", { text: issue.message }),
      ]));
    });
  }

  function checkDraft() {
    var note = $("[data-writer-check-note]");
    return postJSON("/check", draftPayload()).then(function (body) {
      state.issues = body.issues;
      state.checked = JSON.stringify(draftPayload());
      save(); renderIssues();
      if (body.review_error) note.textContent = "Claude's review failed: " + body.review_error;
    });
  }

  function initCheck() {
    var btn = $("[data-writer-check]");
    btn.addEventListener("click", function () {
      btn.disabled = true;
      status("Checking the draft…", "busy");
      checkDraft().then(function () {
        status(state.issues.length ? state.issues.length + " things to look at, listed under Check." : "No problems found.");
      }).catch(function (e) { status(e.message, "error"); })
        .then(function () { btn.disabled = false; });
    });
    renderIssues();
  }

  // ── The pipeline ───────────────────────────────────────────────────────
  var STEP_RUN = {
    facts: function () {
      return postJSON("/facts", briefPayload()).then(function (body) {
        Object.keys(body.details || {}).forEach(function (k) {
          if (!(state.details[k] || "").trim()) state.details[k] = body.details[k];
        });
        state.factsDone = true;
        save(); renderFacts();
      });
    },
    plan: function () {
      if (state.plan) return Promise.resolve();
      return postJSON("/plan", briefPayload()).then(function (body) {
        var plan = body.plan;
        state.plan = plan;
        state.examples = body.examples || [];
        state.title = (plan.title_options || [])[0] || "";
        state.fields = Object.assign({}, plan.fields);
        state.outlines = Object.assign({}, plan.sections);
        save(); renderDoc(); renderBrief();
      });
    },
    write: function () {
      // A section stopped part way is finished first, from where it stopped.
      var partial = state.partial;
      state.partial = null;
      var first = partial && (state.sections[partial] || "").trim()
        ? runSection(partial, "continue")
        : Promise.resolve(true);
      var todo = config.sections.filter(function (s) { return !(state.sections[s.name] || "").trim(); });
      return todo.reduce(function (chain, s) {
        return chain.then(function (ok) {
          if (!ok || stopped) return false;
          return runSection(s.name, "write");
        });
      }, first);
    },
    images: function () {
      // Attached images are used as they are; otherwise suggest some. A
      // failure here doesn't stop the draft.
      if (state.images.length) return Promise.resolve();
      return suggestImages().catch(function (e) {
        if (e.name === "AbortError") throw e;
        $("[data-writer-images-note]").textContent = "Couldn't suggest images: " + e.message;
      });
    },
    check: function () {
      return checkDraft().catch(function (e) {
        if (e.name === "AbortError") throw e;
        $("[data-writer-check-note]").textContent = "The check didn't run: " + e.message;
      });
    },
  };

  function setPipeline(step, error) {
    state.pipeline = { step: step, error: error || null };
    saveNow();
    renderRail();
  }

  function runFrom(step) {
    if (running || !hasBrief()) return;
    running = true;
    stopped = false;
    var i = Math.max(0, STEPS.indexOf(step));
    function next() {
      var name = STEPS[i];
      setPipeline(name);
      if (!state.plan) emptyDoc();
      if (name === "ready") return finish();
      status(STEP_LABELS[name] + "…" + (name === "plan" ? " this can take a minute." : ""), "busy");
      return STEP_RUN[name]().then(function (ok) {
        if (stopped || ok === false) return pause();
        i++;
        return next();
      }, function (e) {
        if (e.name === "AbortError" || stopped) return pause();
        running = false;
        setPipeline(name, e.message);
        status(e.message + " What's written so far is kept.", "error");
      });
    }
    function pause() {
      running = false;
      renderRail();
      if (!state.plan) emptyDoc();
      status("Stopped at " + STEP_LABELS[STEPS[i]].toLowerCase() + ". Edit anything, then Continue.");
    }
    function finish() {
      running = false;
      state.job = null;
      saveNow();
      renderRail();
      var n = state.issues ? state.issues.length : 0;
      status("Ready. Read it through" + (n ? ", look at the " + n + " things under Check," : "") + " then Save as draft.", "ready");
      var card = $("[data-writer-save-card]");
      card.classList.remove("is-ready"); void card.offsetWidth; card.classList.add("is-ready");
    }
    next();
  }

  function initPipeline() {
    $("[data-writer-stop]").addEventListener("click", function () {
      stopped = true;
      if (controller) controller.abort();
    });
    $("[data-writer-resume]").addEventListener("click", function () {
      var p = state.pipeline;
      if (p && p.step === "facts" && p.error) state.factsDone = false;
      runFrom(p ? p.step : "facts");
    });
  }

  // ── Save ───────────────────────────────────────────────────────────────
  function initSave() {
    var btn = $("[data-writer-save]");
    var box = $("[data-writer-save-problems]");
    btn.addEventListener("click", function () {
      if (running || streaming) { status("Wait for the writing to finish, or Stop it first."); return; }
      if (!state.plan) { status("There's no draft to save yet.", "error"); return; }
      var payload = Object.assign(draftPayload(), { images: state.images });
      if (state.checked !== JSON.stringify(draftPayload())
          && !confirm("This version hasn't been checked since the last change. Save it as a draft anyway?")) return;
      btn.disabled = true;
      box.innerHTML = "";
      status("Saving…", "busy");
      fetch(config.base + "/save", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": config.csrf },
        body: JSON.stringify(payload),
      }).then(function (res) {
        return res.json().catch(function () { return null; }).then(function (body) {
          if (!res.ok) {
            var err = new Error(errorMessage(res, body));
            err.problems = body && body.problems;
            throw err;
          }
          return body;
        });
      }).then(function (body) {
        clearTimeout(saveTimer);
        try { localStorage.removeItem(storeKey); } catch (e) { /* ignore */ }
        status("Saved as a draft. Opening it…", "ready");
        window.location.href = body.edit_url;
      }).catch(function (e) {
        status("Not saved.", "error");
        var problems = e.problems && e.problems.length ? e.problems : [e.message];
        box.appendChild(h("div", { class: "wf-alert err" }, [
          h("div", { class: "wf-alert-bar" }),
          h("div", {}, problems.map(function (p) { return h("div", { text: p }); })),
        ]));
        btn.disabled = false;
      });
    });
  }

  // ── Discard ────────────────────────────────────────────────────────────
  $("[data-writer-reset]").addEventListener("click", function () {
    if (!confirm("Discard the brief and everything written so far?")) return;
    stopped = true;
    if (controller) controller.abort();
    clearTimeout(saveTimer);
    try { localStorage.removeItem(storeKey); } catch (e) { /* ignore */ }
    location.reload();
  });

  // ── Start ──────────────────────────────────────────────────────────────
  renderFacts();
  renderDoc();
  renderBrief();
  initImages();
  initCheck();
  initPipeline();
  initSave();
  renderRail();

  if (state.job === "new" && hasBrief()) {
    // Fresh from the composer: build the whole draft.
    state.job = "running";
    saveNow();
    runFrom("facts");
  } else if (state.pipeline && state.pipeline.step !== "ready" && hasBrief()) {
    // Reloaded part way: wait to be told to carry on, so a reload never
    // starts paid calls by itself.
    status(state.pipeline.error
      ? state.pipeline.error + " Try again when you're ready."
      : "Stopped at " + STEP_LABELS[state.pipeline.step].toLowerCase() + ". Continue when you're ready.");
  } else if (state.pipeline && state.pipeline.step === "ready") {
    status("Your draft is here as you left it. Save it when you're ready.", "ready");
  }
})();
