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


  // ── Step 2: plan ───────────────────────────────────────────────────────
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

  var LIMITS = {};
  if (config.seo_title_field) LIMITS[config.seo_title_field.name] = 60;
  if (config.seo_description_field) LIMITS[config.seo_description_field.name] = 160;

  function counter(input, limit) {
    var el = h("div", { class: "wf-field-hint" });
    function update() {
      var n = input.value.length;
      el.textContent = n + " / " + limit + " characters";
      el.classList.toggle("wf-writer-over", n > limit);
    }
    input.addEventListener("input", update);
    update();
    return el;
  }

  function renderPlan() {
    var body = $("[data-writer-plan-body]");
    body.innerHTML = "";
    $("[data-writer-examples]").textContent = state.examples.length
      ? "House style from: " + state.examples.join(", ") : "";
    if (!state.plan) return;

    if (config.title_field) {
      var titleInput = fieldInput(config.title_field, state.title, function (v) {
        state.title = v; save();
      }, { prefix: "plan", hint: false, wide: true });
      var options = h("div", { class: "wf-writer-options" });
      (state.plan.title_options || []).forEach(function (t, i) {
        var id = "writer-title-opt-" + i;
        var radio = h("input", { type: "radio", name: "writer-title-opt", id: id, class: "wf-check" });
        radio.checked = t === state.title;
        radio.addEventListener("change", function () {
          state.title = t; titleInput.input.value = t; save();
        });
        options.appendChild(h("label", { class: "wf-check-row", for: id }, [radio, h("span", { text: t })]));
      });
      body.appendChild(h("div", { class: "wf-writer-group" }, [titleInput.field, options]));
    }

    var fields = h("div", { class: "wf-writer-details wf-mt-4" });
    planFieldInfos().forEach(function (info) {
      var f = fieldInput(info, state.fields[info.name], function (v) {
        state.fields[info.name] = v; save();
      }, { prefix: "plan", hint: false, autosize: true, wide: true });
      if (LIMITS[info.name]) f.field.appendChild(counter(f.input, LIMITS[info.name]));
      if (config.quote_field && info.name === config.quote_field.name) {
        f.field.appendChild(h("div", { class: "wf-field-hint", text: "Must appear word for word in the brief, or stay empty." }));
      }
      fields.appendChild(f.field);
    });
    body.appendChild(fields);

    var outlines = h("div", { class: "wf-writer-details wf-mt-4" });
    config.sections.forEach(function (info) {
      outlines.appendChild(fieldInput(info, state.outlines[info.name], function (v) {
        state.outlines[info.name] = v; save();
      }, { prefix: "outline", label: "Outline · " + info.title, multiline: true, hint: false, autosize: true, wide: true }).field);
    });
    body.appendChild(outlines);
  }

  function initPlan() {
    var btn = $("[data-writer-plan]");
    btn.addEventListener("click", function () {
      if (state.plan && !confirm("Make a new plan? Your edits to the current plan will be replaced.")) return;
      btn.disabled = true;
      status("Planning… this can take a minute.", "busy");
      postJSON("/plan", briefPayload()).then(function (body) {
        var plan = body.plan;
        state.plan = plan;
        state.examples = body.examples || [];
        state.title = (plan.title_options || [])[0] || "";
        state.fields = Object.assign({}, plan.fields);
        state.outlines = Object.assign({}, plan.sections);
        save();
        renderPlan();
        document.dispatchEvent(new CustomEvent("writer:plan"));
        status("Plan ready. Edit anything, then write the sections.");
      }).catch(function (e) {
        status(e.message, "error");
      }).then(function () {
        btn.disabled = false;
        btn.textContent = state.plan ? "Make a new plan" : "Make a plan";
      });
    });
    btn.textContent = state.plan ? "Make a new plan" : "Make a plan";
    renderPlan();
  }


  // ── Step 3: write ──────────────────────────────────────────────────────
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

  var running = null;      // { name, controller } while a section streams
  var writeAllStopped = false;

  function setRunning(name, controller) {
    running = name ? { name: name, controller: controller } : null;
    var stopBtn = $("[data-writer-stop]");
    stopBtn.hidden = !running;
    $all(".wf-writer-section").forEach(function (card) {
      var busy = running && card.dataset.section === running.name;
      card.classList.toggle("is-streaming", !!busy);
      $all("button[data-act]", card).forEach(function (b) {
        if (b.dataset.act === "stop") b.hidden = !busy;
        else b.disabled = !!running;
      });
      $("textarea", card).readOnly = !!busy;
    });
    $("[data-writer-write-all]").disabled = !!running;
    $("[data-writer-plan]").disabled = !!running;
  }

  // Writes, continues or revises one section. Resolves to true when it
  // finished, false when it was stopped or failed.
  function runSection(name, mode, instruction) {
    if (running) return Promise.resolve(false);
    var card = $('.wf-writer-section[data-section="' + name + '"]');
    var ta = $("textarea", card);
    var before = state.sections[name] || "";
    var base = mode === "continue" && before.trim() ? before : "";
    state.undo = state.undo || {};
    state.undo[name] = before;
    $("[data-act=undo]", card).hidden = false;

    var controller = new AbortController();
    setRunning(name, controller);
    if (!base) ta.value = "";
    var streamed = "";
    var finished = null;
    var info = config.sections.filter(function (s) { return s.name === name; })[0];
    status((mode === "revise" ? "Revising " : "Writing ") + info.title + "…", "busy");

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
      status(finished.cut_short
        ? info.title + " hit the length limit. Edit it, or Continue."
        : info.title + " written.");
      return true;
    }).catch(function (e) {
      if (e.name === "AbortError") {
        status("Stopped. The text so far is kept: edit it, then Continue.");
      } else {
        ta.value = before;
        autosize(ta);
        state.sections[name] = before;
        save();
        status(e.message, "error");
      }
      return false;
    }).then(function (ok) {
      setRunning(null);
      document.dispatchEvent(new CustomEvent("writer:sections"));
      return ok;
    });
  }

  function sectionCard(info) {
    var ta = h("textarea", { class: "wf-textarea wf-w-full", rows: 6, id: "writer-section-" + info.name });
    ta.value = state.sections[info.name] || "";
    ta.addEventListener("input", function () {
      state.sections[info.name] = ta.value;
      autosize(ta);
      save();
    });
    var ask = h("input", { type: "text", class: "wf-input sm wf-grow", placeholder: "Ask for changes, e.g. shorter, lead with the result" });
    var card = h("div", { class: "wf-writer-section", "data-section": info.name }, [
      h("label", { class: "wf-label", for: ta.id, text: info.title }),
      ta,
      h("div", { class: "wf-writer-actions" }, [
        h("button", { type: "button", class: "wf-btn sm", "data-act": "write", text: "Write",
          onclick: function () {
            if ((state.sections[info.name] || "").trim() && !confirm("Replace this section with a new version?")) return;
            runSection(info.name, "write");
          } }),
        h("button", { type: "button", class: "wf-btn sm ghost", "data-act": "continue", text: "Continue",
          onclick: function () { runSection(info.name, "continue"); } }),
        h("button", { type: "button", class: "wf-btn sm ghost", "data-act": "stop", text: "Stop", hidden: true,
          onclick: stopRunning }),
        h("button", { type: "button", class: "wf-btn sm ghost", "data-act": "undo", text: "Undo",
          hidden: !(state.undo && info.name in state.undo),
          onclick: function () {
            var prev = (state.undo || {})[info.name];
            if (prev === undefined) return;
            delete state.undo[info.name];
            state.sections[info.name] = prev;
            ta.value = prev;
            autosize(ta);
            this.hidden = true;
            save();
          } }),
        ask,
        h("button", { type: "button", class: "wf-btn sm ghost", "data-act": "revise", text: "Apply",
          onclick: function () {
            if (!ask.value.trim()) { ask.focus(); return; }
            runSection(info.name, "revise", ask.value).then(function (ok) { if (ok) ask.value = ""; });
          } }),
      ]),
    ]);
    requestAnimationFrame(function () { autosize(ta); });
    return card;
  }

  function stopRunning() {
    writeAllStopped = true;
    if (running) running.controller.abort();
  }

  function showAfterPlan() {
    $all("[data-writer-needs-plan]").forEach(function (el) { el.hidden = !state.plan; });
  }

  function initWrite() {
    var box = $("[data-writer-sections]");
    config.sections.forEach(function (info) { box.appendChild(sectionCard(info)); });
    $("[data-writer-stop]").addEventListener("click", stopRunning);
    $("[data-writer-write-all]").addEventListener("click", function () {
      writeAllStopped = false;
      var todo = config.sections.filter(function (s) { return !(state.sections[s.name] || "").trim(); });
      if (!todo.length) { status("Every section has text. Use Write on a section to replace it."); return; }
      todo.reduce(function (chain, s) {
        return chain.then(function (ok) { return ok && !writeAllStopped ? runSection(s.name, "write") : false; });
      }, Promise.resolve(true));
    });
    document.addEventListener("writer:plan", showAfterPlan);
    showAfterPlan();
  }


  // ── Step 4: images ─────────────────────────────────────────────────────
  function fileUrl(img) {
    return config.uploads_url + "/file/" + img.hash + "/" + encodeURIComponent(img.filename);
  }

  function isChosen(hash) {
    return state.images.some(function (i) { return i.hash === hash; });
  }

  function choose(img) {
    var ref = { hash: img.hash, filename: img.filename, mime: img.mime, size: img.size };
    if (isChosen(img.hash)) return;
    state.images = config.image_multiple ? state.images.concat([ref]) : [ref];
    save();
    renderImages();
  }

  function unchoose(hash) {
    state.images = state.images.filter(function (i) { return i.hash !== hash; });
    save();
    renderImages();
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

  var lastSuggestions = [];
  function renderImages() {
    var box = $("[data-writer-suggestions]");
    if (!box) return;
    box.innerHTML = "";
    lastSuggestions.forEach(function (img) {
      var chosen = isChosen(img.hash);
      box.appendChild(imageCard(img, img.reason, h("button", {
        type: "button", class: "wf-btn sm" + (chosen ? " ghost" : ""), text: chosen ? "Chosen" : "Use",
        onclick: function () { chosen ? unchoose(img.hash) : choose(img); },
      })));
    });
    var chosenBox = $("[data-writer-chosen]");
    chosenBox.innerHTML = "";
    if (!state.images.length) chosenBox.appendChild(h("div", { class: "wf-fg-muted wf-t-xs", text: "None yet." }));
    state.images.forEach(function (img) {
      chosenBox.appendChild(imageCard(img, null, h("button", {
        type: "button", class: "wf-btn sm ghost", text: "Remove",
        onclick: function () { unchoose(img.hash); },
      })));
    });
  }

  function initImages() {
    var btn = $("[data-writer-suggest]");
    if (!btn) return;
    var note = $("[data-writer-images-note]");
    btn.addEventListener("click", function () {
      btn.disabled = true;
      status("Looking through the media library… images not seen before are described first.", "busy");
      postJSON("/images", Object.assign(briefPayload(), {
        title: state.title, fields: state.fields, sections: state.sections,
      })).then(function (body) {
        lastSuggestions = body.suggestions;
        renderImages();
        var parts = [];
        if (body.described_now) parts.push(body.described_now + " new images described");
        if (body.undescribed_left) parts.push(body.undescribed_left + " still to describe: suggest again to include them");
        note.textContent = parts.join(" · ");
        status(body.suggestions.length ? "Suggested " + body.suggestions.length + " images." : "No images in the library fit this entry.");
      }).catch(function (e) {
        status(e.message, "error");
      }).then(function () { btn.disabled = false; });
    });

    var drop = $("[data-writer-image-drop]");
    var input = $("[data-writer-image-file]");
    function upload(file) {
      if (!file) return;
      if (file.type.indexOf("image/") !== 0) { status(file.name + " isn't an image.", "error"); return; }
      drop.classList.add("is-disabled");
      status("Uploading " + file.name + "…", "busy");
      var form = new FormData();
      form.append("file", file);
      fetch(config.uploads_url, {
        method: "POST", headers: { "X-CSRF-Token": config.csrf }, body: form,
      }).then(function (res) {
        return res.json().catch(function () { return null; }).then(function (b) {
          if (!res.ok) throw new Error(errorMessage(res, b));
          return b;
        });
      }).then(function (img) {
        choose(img);
        status("Uploaded " + img.filename + ".");
      }).catch(function (e) {
        status(e.message, "error");
      }).then(function () {
        drop.classList.remove("is-disabled");
        input.value = "";
      });
    }
    input.addEventListener("change", function () { upload(input.files[0]); });
    drop.addEventListener("dragover", function (e) { e.preventDefault(); drop.classList.add("is-dragover"); });
    drop.addEventListener("dragleave", function () { drop.classList.remove("is-dragover"); });
    drop.addEventListener("drop", function (e) {
      e.preventDefault(); drop.classList.remove("is-dragover"); upload(e.dataTransfer.files[0]);
    });
    renderImages();
  }


  // ── Step 5: check ──────────────────────────────────────────────────────
  var KIND_LABELS = {
    banned_phrase: "Banned phrase", copied: "Copied", number: "Number not in brief",
    quote: "Quote not in brief", length: "Too long", language: "Language", fact: "Not in brief",
  };
  var KIND_TONE = { banned_phrase: "err", copied: "err", number: "err", quote: "err", fact: "err", length: "warn", language: "warn" };

  function fieldTitle(name) {
    var all = config.sections.concat(planFieldInfos(), config.title_field ? [config.title_field] : []);
    var hit = all.filter(function (f) { return f.name === name; })[0];
    return hit ? hit.title : name;
  }

  function fieldElement(name) {
    if (config.title_field && name === config.title_field.name) return document.getElementById("writer-plan-" + name);
    return document.getElementById("writer-section-" + name) || document.getElementById("writer-plan-" + name);
  }

  function showIssue(issue) {
    var el = fieldElement(issue.field);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.focus();
    var at = el.value.indexOf(issue.text);
    if (at < 0) at = el.value.toLowerCase().indexOf(issue.text.toLowerCase());
    if (at >= 0) el.setSelectionRange(at, at + issue.text.length);
  }

  function draftPayload() {
    return Object.assign(briefPayload(), { title: state.title, fields: state.fields, sections: state.sections });
  }

  function renderIssues(issues) {
    var box = $("[data-writer-issues]");
    box.innerHTML = "";
    if (!issues) return;
    if (!issues.length) {
      box.appendChild(h("div", { class: "wf-alert ok wf-mt-3" }, [h("div", { class: "wf-alert-bar" }), h("div", { text: "No problems found." })]));
      return;
    }
    issues.forEach(function (issue) {
      box.appendChild(h("button", { type: "button", class: "wf-writer-issue", onclick: function () { showIssue(issue); } }, [
        h("span", { class: "wf-tag " + (KIND_TONE[issue.kind] || ""), text: KIND_LABELS[issue.kind] || issue.kind }),
        h("span", { class: "wf-writer-issue-body" }, [
          h("span", { class: "wf-t-xs wf-fg-muted", text: fieldTitle(issue.field) }),
          h("q", { text: issue.text.length > 160 ? issue.text.slice(0, 160) + "…" : issue.text }),
          h("span", { text: issue.message }),
        ]),
      ]));
    });
  }

  function initCheck() {
    var btn = $("[data-writer-check]");
    var note = $("[data-writer-check-note]");
    btn.addEventListener("click", function () {
      btn.disabled = true;
      status("Checking the draft…", "busy");
      postJSON("/check", draftPayload()).then(function (body) {
        state.checked = JSON.stringify(draftPayload());
        save();
        renderIssues(body.issues);
        note.textContent = body.review_error ? "Claude's review failed: " + body.review_error : "";
        status(body.issues.length ? body.issues.length + " things to look at." : "No problems found.");
      }).catch(function (e) {
        status(e.message, "error");
      }).then(function () { btn.disabled = false; });
    });
  }


  // ── Step 6: save ───────────────────────────────────────────────────────
  function initSave() {
    var btn = $("[data-writer-save]");
    var box = $("[data-writer-save-problems]");
    btn.addEventListener("click", function () {
      if (running) return;
      var payload = Object.assign(draftPayload(), { images: state.images });
      if (state.checked !== JSON.stringify(draftPayload())
          && !confirm("This version hasn't been checked. Save it as a draft anyway?")) return;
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
        status("Saved as a draft. Opening it…");
        window.location.href = body.edit_url;
      }).catch(function (e) {
        status("Not saved.", "error");
        var problems = e.problems && e.problems.length ? e.problems : [e.message];
        box.appendChild(h("div", { class: "wf-alert err wf-mt-3" }, [
          h("div", { class: "wf-alert-bar" }),
          h("div", {}, problems.map(function (p) { return h("div", { text: p }); })),
        ]));
        btn.disabled = false;
      });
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
  initPlan();
  initWrite();
  initImages();
  initCheck();
  initSave();
})();
