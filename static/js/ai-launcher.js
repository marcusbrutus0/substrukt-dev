// Write with AI: the floating launcher and the brief composer it opens.
//
// The launcher is part of the page content, so it comes and goes with htmx
// navigation; this script listens on the document and builds the composer the
// first time it is opened. On Send it reads the attached documents, uploads
// the images, hands everything to the draft page through localStorage, and
// opens that page, which builds the case study.
(function () {
  "use strict";

  var DOC_TYPES = [".pdf", ".docx", ".txt", ".md"];
  var MAX_FILES = 12;
  var MAX_IMAGE_MB = 25;
  var ASKS = [
    "Lead with the results",
    "Keep it short",
    "Focus on the strategy",
    "Plain, confident tone",
  ];

  var modal = null; // { key, config, el, backdrop, ... } once built
  var opener = null;

  function reducedMotion() {
    return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function h(tag, attrs, children) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === "text") el.textContent = v;
      else if (k === "html") el.innerHTML = v;
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    });
    (children || []).forEach(function (c) {
      if (c === null || c === undefined) return;
      el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return el;
  }

  var SPARK = '<svg class="wf-writer-spark" viewBox="0 0 24 24" aria-hidden="true">' +
    '<path d="M12 1.5 14.2 9.8 22.5 12 14.2 14.2 12 22.5 9.8 14.2 1.5 12 9.8 9.8Z"/>' +
    '<path class="wf-writer-spark-sm" d="M19.5 1.5 20.3 3.7 22.5 4.5 20.3 5.3 19.5 7.5 18.7 5.3 16.5 4.5 18.7 3.7Z"/></svg>';
  var CLIP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11.5 12.5 20a5 5 0 0 1-7-7L14 4.5a3.5 3.5 0 0 1 5 5L10.5 18a2 2 0 0 1-3-3L15 7.5"/></svg>';

  function sizeText(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function writerKey(config) { return "substrukt-writer:" + config.app + ":" + config.schema; }
  function composeKey(config) { return "substrukt-writer-compose:" + config.app + ":" + config.schema; }

  function readJSON(key) {
    try { return JSON.parse(localStorage.getItem(key) || "null"); } catch (e) { return null; }
  }

  function inProgress(config) {
    var s = readJSON(writerKey(config));
    return !!(s && (s.plan || s.job));
  }

  function errorText(res, body) {
    if (body && body.error) return body.error;
    if (res.status === 429) return "Too many requests. Wait a little and try again.";
    if (res.status === 413) return "That file is too large.";
    return "Something went wrong (" + res.status + ").";
  }

  function postForm(url, file, csrf) {
    var form = new FormData();
    form.append("file", file);
    return fetch(url, { method: "POST", headers: { "X-CSRF-Token": csrf }, body: form })
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (body) {
          if (!res.ok) throw new Error(errorText(res, body));
          return body;
        });
      });
  }

  // ── Building the composer ──────────────────────────────────────────────
  function build(config) {
    var m = { key: config.app + ":" + config.schema, config: config, files: [], asks: [], busy: false };

    m.backdrop = h("div", { class: "wf-writer-backdrop", hidden: true });
    m.input = h("textarea", {
      class: "wf-writer-composer-input",
      rows: 6,
      "aria-label": "Brief",
      placeholder: "Paste the brief, or tell me about the project: the client, what they needed, " +
        "what you did, and the results with their numbers. Add quotes with who said them.",
    });
    m.filesBox = h("div", { class: "wf-writer-files", "aria-live": "polite" });
    m.fileInput = h("input", {
      type: "file", multiple: true, hidden: true,
      accept: DOC_TYPES.join(",") + (config.images ? ",image/*" : ""),
    });
    m.send = h("button", { type: "button", class: "wf-btn primary wf-writer-send" }, [
      h("span", { text: "Write it" }),
      h("kbd", { text: navigator.platform.indexOf("Mac") >= 0 ? "⌘↵" : "Ctrl ↵" }),
    ]);
    m.error = h("div", { class: "wf-writer-modal-error", role: "alert" });
    m.title = h("h2", { class: "wf-writer-modal-title", id: "wf-writer-modal-title" });

    var attach = h("button", {
      type: "button", class: "wf-btn ghost sm wf-writer-attach", html: CLIP + "<span>Attach</span>",
      onclick: function () { m.fileInput.click(); },
    });
    var hint = h("span", {
      class: "wf-writer-composer-hint",
      text: config.images ? "PDF, Word, text or images" : "PDF, Word or text files",
    });

    var chips = h("div", { class: "wf-writer-chips", "data-reveal": true }, [
      h("span", { class: "wf-writer-chips-label", text: "Also:" }),
    ]);
    ASKS.forEach(function (ask) {
      var chip = h("button", { type: "button", class: "wf-writer-chip", "aria-pressed": "false", text: ask });
      chip.addEventListener("click", function () {
        var on = m.asks.indexOf(ask) < 0;
        m.asks = on ? m.asks.concat([ask]) : m.asks.filter(function (a) { return a !== ask; });
        chip.classList.toggle("is-on", on);
        chip.setAttribute("aria-pressed", on ? "true" : "false");
        remember(m);
      });
      chips.appendChild(chip);
    });
    m.chips = chips;

    var published = config.published || 0;
    var lede = h("p", {
      class: "wf-writer-modal-lede", "data-reveal": true,
      text: (published
        ? "It writes in the voice of your " + published + " published " + config.schema_title.toLowerCase() +
          ", using only the facts you give it."
        : "It writes from the facts you give it, and nothing else.") +
        " You'll get the whole draft on the next page to read and adjust.",
    });

    m.resume = h("div", { class: "wf-writer-resume", "data-reveal": true, hidden: true }, [
      h("span", { text: "A draft is already in progress. Sending a new brief replaces it." }),
      h("a", { class: "wf-btn sm", href: config.write_url, text: "Open it" }),
    ]);

    var composer = h("div", { class: "wf-writer-composer", "data-reveal": true }, [
      m.input,
      m.filesBox,
      h("div", { class: "wf-writer-composer-bar" }, [attach, hint, m.send]),
    ]);

    m.close = h("button", {
      type: "button", class: "wf-btn ghost sm wf-writer-modal-close", "aria-label": "Close", text: "Esc ✕",
    });

    m.el = h("div", {
      class: "wf-writer-modal", role: "dialog", "aria-modal": "true",
      "aria-labelledby": "wf-writer-modal-title", tabindex: "-1", hidden: true,
    }, [
      h("div", { class: "wf-writer-drop", text: "Drop to attach" }),
      h("div", { class: "wf-writer-modal-head" }, [
        h("span", { html: SPARK }),
        h("strong", { text: "Write with AI" }),
        h("span", { text: "· " + config.schema_title }),
        m.close,
      ]),
      h("div", { class: "wf-writer-modal-body" }, [m.title, lede, m.resume, composer, chips, m.error]),
      h("div", { class: "wf-writer-modal-foot", "data-reveal": true }, [
        h("span", { text: "Saved as a draft only. Nothing is published." }),
      ]),
      m.fileInput,
    ]);

    document.body.appendChild(m.backdrop);
    document.body.appendChild(m.el);

    // Typing.
    m.input.addEventListener("input", function () { autosize(m.input); remember(m); clearError(m); });
    m.input.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(m); }
    });
    m.input.addEventListener("paste", function (e) {
      var files = Array.prototype.slice.call((e.clipboardData && e.clipboardData.files) || []);
      if (files.length) { e.preventDefault(); addFiles(m, files); }
    });

    // Files.
    m.fileInput.addEventListener("change", function () {
      addFiles(m, Array.prototype.slice.call(m.fileInput.files));
      m.fileInput.value = "";
    });
    var depth = 0;
    m.el.addEventListener("dragenter", function (e) { e.preventDefault(); depth++; m.el.classList.add("is-dragover"); });
    m.el.addEventListener("dragover", function (e) { e.preventDefault(); });
    m.el.addEventListener("dragleave", function () { if (--depth <= 0) { depth = 0; m.el.classList.remove("is-dragover"); } });
    m.el.addEventListener("drop", function (e) {
      e.preventDefault(); depth = 0; m.el.classList.remove("is-dragover");
      addFiles(m, Array.prototype.slice.call(e.dataTransfer.files));
    });

    m.send.addEventListener("click", function () { send(m); });
    m.close.addEventListener("click", function () { close(m); });
    m.backdrop.addEventListener("click", function () { close(m); });
    m.el.addEventListener("keydown", function (e) {
      if (e.key === "Escape") { e.preventDefault(); close(m); }
      if (e.key === "Tab") trapFocus(m, e);
    });

    restore(m);
    return m;
  }

  function autosize(el) {
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight + 2, window.innerHeight * 0.44) + "px";
    el.style.overflowY = el.scrollHeight > window.innerHeight * 0.44 ? "auto" : "hidden";
  }

  function trapFocus(m, e) {
    var items = Array.prototype.slice.call(
      m.el.querySelectorAll("button:not([disabled]), textarea, a[href], input:not([hidden])")
    ).filter(function (x) { return x.offsetParent !== null; });
    if (!items.length) return;
    var first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  // The typed text and the chosen asks survive closing and reloading.
  function remember(m) {
    try {
      localStorage.setItem(composeKey(m.config), JSON.stringify({ text: m.input.value, asks: m.asks }));
    } catch (e) { /* full */ }
  }
  function restore(m) {
    var saved = readJSON(composeKey(m.config));
    if (!saved) return;
    m.input.value = saved.text || "";
    m.asks = saved.asks || [];
    Array.prototype.forEach.call(m.chips.querySelectorAll(".wf-writer-chip"), function (chip) {
      var on = m.asks.indexOf(chip.textContent) >= 0;
      chip.classList.toggle("is-on", on);
      chip.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function showError(m, text) { m.error.textContent = text; }
  function clearError(m) { m.error.textContent = ""; }

  function isDoc(file) {
    var name = file.name.toLowerCase();
    return DOC_TYPES.some(function (ext) { return name.slice(-ext.length) === ext; });
  }
  function isImage(file) { return (file.type || "").indexOf("image/") === 0; }

  function addFiles(m, files) {
    if (m.busy) return;
    clearError(m);
    files.forEach(function (file) {
      if (m.files.length >= MAX_FILES) { showError(m, "Up to " + MAX_FILES + " files at a time."); return; }
      var kind = isImage(file) ? "image" : isDoc(file) ? "doc" : null;
      if (!kind || (kind === "image" && !m.config.images)) {
        showError(m, file.name + " can't be used. Attach PDF, Word or text files" + (m.config.images ? ", or images." : "."));
        return;
      }
      var limit = kind === "image" ? MAX_IMAGE_MB : m.config.max_brief_mb;
      if (file.size > limit * 1024 * 1024) { showError(m, file.name + " is over " + limit + " MB."); return; }
      var dup = m.files.some(function (f) { return f.file.name === file.name && f.file.size === file.size; });
      if (dup) return;
      var item = { file: file, kind: kind, result: null };
      item.el = fileChip(m, item);
      m.files.push(item);
      m.filesBox.appendChild(item.el);
    });
  }

  function fileChip(m, item) {
    var f = item.file;
    var ext = (f.name.split(".").pop() || "").toUpperCase().slice(0, 4);
    var remove = h("button", {
      type: "button", class: "wf-writer-file-remove", "aria-label": "Remove " + f.name, text: "×",
      onclick: function () {
        if (m.busy) return;
        m.files = m.files.filter(function (x) { return x !== item; });
        if (item.url) URL.revokeObjectURL(item.url);
        item.el.remove();
      },
    });
    var visual;
    if (item.kind === "image") {
      item.url = URL.createObjectURL(f);
      visual = h("img", { src: item.url, alt: "" });
    } else {
      visual = h("span", { class: "wf-writer-file-kind", text: ext || "DOC" });
    }
    return h("div", { class: "wf-writer-file" + (item.kind === "image" ? " is-image" : ""), title: f.name }, [
      visual,
      h("span", { class: "wf-writer-file-name", text: f.name }),
      h("span", { class: "wf-writer-file-size", text: sizeText(f.size) }),
      remove,
    ]);
  }

  function setBusy(m, busy) {
    m.busy = busy;
    m.input.readOnly = busy;
    m.send.disabled = busy;
    m.send.classList.toggle("is-loading", busy);
    m.el.setAttribute("aria-busy", busy ? "true" : "false");
  }

  // ── Sending ────────────────────────────────────────────────────────────
  function send(m) {
    if (m.busy) return;
    clearError(m);
    var text = m.input.value.trim();
    var docs = m.files.filter(function (f) { return f.kind === "doc"; });
    if (!text && !docs.length) {
      showError(m, m.files.length
        ? "Add a few words or a document too: images alone aren't enough to write from."
        : "Write or paste the brief, or attach a document.");
      m.input.focus();
      return;
    }
    if (inProgress(m.config) && !confirm("Replace the draft that's in progress with this new brief?")) return;

    setBusy(m, true);
    // One file at a time, keeping what already worked if a later one fails.
    var chain = Promise.resolve();
    m.files.forEach(function (item) {
      chain = chain.then(function () {
        if (item.result) return;
        item.el.className = item.el.className.replace(/ is-(done|error|busy)/g, "") + " is-busy";
        var url = item.kind === "doc" ? m.config.base + "/brief" : m.config.uploads_url;
        return postForm(url, item.file, m.config.csrf).then(function (body) {
          item.result = body;
          item.el.classList.remove("is-busy");
          item.el.classList.add("is-done");
        }, function (e) {
          item.el.classList.remove("is-busy");
          item.el.classList.add("is-error");
          throw new Error(item.file.name + ": " + e.message);
        });
      });
    });

    chain.then(function () {
      var briefParts = [];
      var images = [];
      m.files.forEach(function (item) {
        if (item.kind === "doc") briefParts.push("--- From " + item.result.filename + " ---\n" + item.result.text);
        else images.push({ hash: item.result.hash, filename: item.result.filename, mime: item.result.mime, size: item.result.size });
      });
      var note = text;
      if (m.asks.length) note += (note ? "\n\n" : "") + "Also: " + m.asks.join(". ") + ".";
      var fresh = {
        job: "new",
        note: note,
        brief: briefParts.join("\n\n"),
        files: m.files.map(function (f) { return { name: f.file.name, kind: f.kind }; }),
        details: {}, plan: null, title: "", fields: {}, outlines: {}, sections: {},
        images: images, examples: [],
      };
      localStorage.setItem(writerKey(m.config), JSON.stringify(fresh));
      localStorage.removeItem(composeKey(m.config));
      m.send.classList.remove("is-loading");
      m.send.firstChild.textContent = "Opening the draft…";
      window.location.href = m.config.write_url;
    }).catch(function (e) {
      setBusy(m, false);
      showError(m, e.message + " Nothing was sent. Remove the file or try again.");
    });
  }

  // ── Opening and closing ────────────────────────────────────────────────
  function typeTitle(m, text, delay) {
    var caret = h("span", { class: "wf-writer-caret", "aria-hidden": "true" });
    m.title.textContent = "";
    m.title.setAttribute("aria-label", text);
    if (reducedMotion()) { m.title.textContent = text; return; }
    var i = 0;
    var node = document.createTextNode("");
    m.title.appendChild(node);
    m.title.appendChild(caret);
    clearInterval(m.typing);
    setTimeout(function () {
      m.typing = setInterval(function () {
        i++;
        node.data = text.slice(0, i);
        if (i >= text.length) {
          clearInterval(m.typing);
          setTimeout(function () { caret.remove(); }, 1400);
        }
      }, 24);
    }, delay);
  }

  // "Case Studies" → "case study", "Projects" → "project".
  function singular(title) {
    var t = title.toLowerCase();
    if (/ies$/.test(t)) return t.slice(0, -3) + "y";
    if (/s$/.test(t) && !/ss$/.test(t)) return t.slice(0, -1);
    return t;
  }

  function open(button) {
    var holder = button.closest("[data-writer-launcher]");
    var cfgEl = holder && holder.querySelector("[data-writer-launch-config]");
    if (!cfgEl) return;
    var config = JSON.parse(cfgEl.textContent);
    var key = config.app + ":" + config.schema;
    if (modal && modal.key !== key) { modal.el.remove(); modal.backdrop.remove(); modal = null; }
    if (!modal) modal = build(config);
    var m = modal;
    m.config.csrf = config.csrf;
    opener = button;
    m.resume.hidden = !inProgress(config);
    clearError(m);

    m.el.getAnimations().concat(m.backdrop.getAnimations()).forEach(function (a) { a.cancel(); });
    m.backdrop.hidden = false;
    m.el.hidden = false;
    document.documentElement.style.overflow = "hidden";
    typeTitle(m, "What's the " + singular(config.schema_title) + " about?", reducedMotion() ? 0 : 260);

    var done = function () {
      autosize(m.input);
      m.input.focus();
      m.input.setSelectionRange(m.input.value.length, m.input.value.length);
    };
    if (reducedMotion()) { m.backdrop.style.opacity = 1; done(); return; }

    button.classList.add("is-opening");
    var reveal = Array.prototype.slice.call(m.el.querySelectorAll("[data-reveal]"));
    reveal.forEach(function (el, i) { el.style.transitionDelay = (140 + i * 55) + "ms"; });
    m.el.classList.add("is-revealing");

    // Grow the dialog out of the button: clip it to the button's box, then
    // open the clip to the full dialog. The hard shadow lands last.
    var b = button.getBoundingClientRect();
    var r = m.el.getBoundingClientRect();
    var from = "inset(" + [b.top - r.top, r.right - b.right, r.bottom - b.bottom, b.left - r.left]
      .map(function (n) { return Math.max(0, n) + "px"; }).join(" ") + ")";
    m.backdrop.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: "ease-out", fill: "forwards" });
    var grow = m.el.animate(
      [
        { clipPath: from, boxShadow: "0 0 0 0 transparent", background: "var(--accent)" },
        { clipPath: "inset(0 0 0 0)", boxShadow: "0 0 0 0 transparent", background: "var(--bg)", offset: 0.75 },
        { clipPath: "inset(0 0 0 0)", boxShadow: "0 0 0 0 transparent", background: "var(--bg)" },
      ],
      { duration: 420, easing: "cubic-bezier(0.2, 0.9, 0.1, 1)" }
    );
    requestAnimationFrame(function () { requestAnimationFrame(function () { m.el.classList.remove("is-revealing"); }); });
    grow.onfinish = function () {
      m.el.animate(
        [
          { transform: "translate(-50%, -50%)", boxShadow: "0 0 0 0 var(--accent)" },
          { transform: "translate(calc(-50% - 4px), calc(-50% - 4px))", boxShadow: "12px 12px 0 0 var(--accent)", offset: 0.6 },
          { transform: "translate(-50%, -50%)", boxShadow: "8px 8px 0 0 var(--accent)" },
        ],
        { duration: 220, easing: "cubic-bezier(0.2, 0.9, 0.1, 1)" }
      );
      button.classList.remove("is-opening");
      reveal.forEach(function (el) { el.style.transitionDelay = ""; });
      done();
    };
  }

  function close(m) {
    if (m.busy || m.el.hidden) return;
    var finish = function () {
      m.el.hidden = true;
      m.backdrop.hidden = true;
      m.backdrop.style.opacity = "";
      m.el.getAnimations().concat(m.backdrop.getAnimations()).forEach(function (a) { a.cancel(); });
      document.documentElement.style.overflow = "";
      clearInterval(m.typing);
      if (opener && document.body.contains(opener)) opener.focus();
    };
    if (reducedMotion() || !opener || !document.body.contains(opener)) { finish(); return; }
    var b = opener.getBoundingClientRect();
    var r = m.el.getBoundingClientRect();
    var to = "inset(" + [b.top - r.top, r.right - b.right, r.bottom - b.bottom, b.left - r.left]
      .map(function (n) { return Math.max(0, n) + "px"; }).join(" ") + ")";
    m.backdrop.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: "ease-in", fill: "forwards" });
    m.el.animate(
      [
        { clipPath: "inset(0 0 0 0)", boxShadow: "0 0 0 0 transparent" },
        { clipPath: to, boxShadow: "0 0 0 0 transparent", background: "var(--accent)" },
      ],
      { duration: 240, easing: "cubic-bezier(0.6, 0, 0.8, 0.2)", fill: "forwards" }
    ).onfinish = finish;
  }

  document.addEventListener("click", function (e) {
    var button = e.target.closest && e.target.closest("[data-writer-launch]");
    if (button) { e.preventDefault(); open(button); }
  });
})();
