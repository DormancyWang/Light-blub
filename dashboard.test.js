const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");

const DashboardUtils = require("./dashboard-utils.js");

const dashboardHtml = fs.readFileSync(path.join(__dirname, "dashboard.html"), "utf8");
const dashboardUtilsScript = fs.readFileSync(path.join(__dirname, "dashboard-utils.js"), "utf8");
const dashboardScript = fs.readFileSync(path.join(__dirname, "dashboard.js"), "utf8");

async function flushAsync(turns = 4) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function readBlobText(win, blob) {
  if (typeof blob.text === "function") {
    return blob.text();
  }
  return new Promise((resolve, reject) => {
    const reader = new win.FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error("Failed to read Blob"));
    reader.readAsText(blob);
  });
}

function createSampleGroups() {
  return [
    {
      key: "page-marker:https://alpha.example.test/docs/react-guide",
      url: "https://alpha.example.test/docs/react-guide",
      annotations: [
        {
          id: "a1",
          text: "Hooks let you reuse stateful logic",
          note: "Check useEffect cleanup",
          color: "yellow",
          style: "highlight"
        },
        {
          id: "a2",
          text: "Concurrent rendering improves responsiveness",
          note: "",
          color: "mint",
          style: "highlight"
        },
        {
          id: "a3",
          text: "Legacy annotation without valid color",
          note: "fallback color note",
          color: "purple",
          style: "highlight"
        }
      ]
    },
    {
      key: "page-marker:https://beta.example.test/blog/css-grid",
      url: "https://beta.example.test/blog/css-grid",
      annotations: [
        {
          id: "b1",
          text: "Subgrid aligns nested tracks cleanly",
          note: "Great for card layouts",
          color: "coral",
          style: "highlight"
        },
        {
          id: "b2",
          text: "Fractional units distribute remaining space",
          note: "Compare with React flexbox patterns",
          color: "mint",
          style: "highlight"
        }
      ]
    }
  ];
}

function createSampleStorage() {
  const groups = createSampleGroups();
  const stored = {};
  for (const group of groups) {
    stored[group.key] = structuredClone(group.annotations);
  }
  return stored;
}

async function createDashboard(initialStored = {}) {
  const dom = new JSDOM(dashboardHtml, {
    runScripts: "outside-only",
    url: "chrome-extension://test-extension/dashboard.html"
  });
  const stored = structuredClone(initialStored);
  const storageListeners = [];

  dom.window.chrome = {
    runtime: { id: "test-extension" },
    storage: {
      local: {
        async get(query) {
          if (query == null) {
            return structuredClone(stored);
          }
          if (typeof query === "string") {
            return query in stored ? { [query]: structuredClone(stored[query]) } : {};
          }
          if (Array.isArray(query)) {
            const result = {};
            for (const key of query) {
              if (key in stored) {
                result[key] = structuredClone(stored[key]);
              }
            }
            return result;
          }
          const result = { ...query };
          for (const key of Object.keys(query)) {
            if (key in stored) {
              result[key] = structuredClone(stored[key]);
            }
          }
          return result;
        },
        async set(values) {
          Object.assign(stored, structuredClone(values));
        },
        async remove(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) {
            delete stored[key];
          }
        }
      },
      onChanged: {
        addListener(listener) {
          storageListeners.push(listener);
        }
      }
    }
  };

  let blobCounter = 0;
  const createdObjects = new Map();
  const revokedUrls = [];
  const downloads = [];

  dom.window.URL.createObjectURL = (blob) => {
    const objectUrl = `blob:test-${++blobCounter}`;
    createdObjects.set(objectUrl, blob);
    return objectUrl;
  };
  dom.window.URL.revokeObjectURL = (objectUrl) => {
    revokedUrls.push(objectUrl);
  };
  dom.window.HTMLAnchorElement.prototype.click = function click() {
    downloads.push({
      download: this.download,
      href: this.href,
      blob: createdObjects.get(this.href) || null
    });
  };

  dom.window.eval(dashboardUtilsScript);
  dom.window.eval(dashboardScript);
  await flushAsync();

  return {
    dom,
    stored,
    downloads,
    revokedUrls,
    async triggerStorageChange(changes, areaName = "local") {
      for (const listener of storageListeners) {
        listener(changes, areaName);
      }
      await flushAsync();
    }
  };
}

function setSearchValue(dom, value) {
  const searchInput = dom.window.document.querySelector("#search");
  searchInput.value = value;
  searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

function getRenderedExcerpts(dom) {
  return [...dom.window.document.querySelectorAll(".item .excerpt")].map((el) => el.textContent);
}

// =============================================================================
// A. Pure unit tests on dashboard-utils.js
// =============================================================================

test("DashboardUtils exports expected MARKER_COLORS and COLOR_LABELS constants", () => {
  assert.deepEqual(DashboardUtils.MARKER_COLORS, {
    yellow: "#ffe36e",
    mint: "#9fe3c1",
    coral: "#ffb6a6"
  });
  assert.deepEqual(DashboardUtils.COLOR_LABELS, {
    yellow: "黄色",
    mint: "薄荷绿",
    coral: "珊瑚红"
  });
});

test("DashboardUtils.normalizeColor returns known colors and falls back to yellow", () => {
  assert.equal(DashboardUtils.normalizeColor("yellow"), "yellow");
  assert.equal(DashboardUtils.normalizeColor("mint"), "mint");
  assert.equal(DashboardUtils.normalizeColor("coral"), "coral");

  assert.equal(DashboardUtils.normalizeColor(undefined), "yellow");
  assert.equal(DashboardUtils.normalizeColor(null), "yellow");
  assert.equal(DashboardUtils.normalizeColor(""), "yellow");
  assert.equal(DashboardUtils.normalizeColor("blue"), "yellow");
  assert.equal(DashboardUtils.normalizeColor("YELLOW"), "yellow");
  assert.equal(DashboardUtils.normalizeColor(123), "yellow");
});

test("DashboardUtils.filterPageGroups handles empty query, search by text/note/URL, and case/trim", () => {
  const groups = createSampleGroups();

  // Default / empty query + all returns everything
  const allDefault = DashboardUtils.filterPageGroups(groups);
  assert.equal(allDefault.length, 2);
  assert.equal(allDefault[0].annotations.length, 3);
  assert.equal(allDefault[1].annotations.length, 2);

  const allExplicit = DashboardUtils.filterPageGroups(groups, { query: "   ", color: "all" });
  assert.equal(allExplicit.length, 2);
  assert.equal(allExplicit[0].annotations.length, 3);
  assert.equal(allExplicit[1].annotations.length, 2);

  // Search by text (case-insensitive & trimmed)
  const byText = DashboardUtils.filterPageGroups(groups, { query: "  SUBGRID  " });
  assert.equal(byText.length, 1);
  assert.equal(byText[0].url, "https://beta.example.test/blog/css-grid");
  assert.deepEqual(byText[0].annotations.map((a) => a.id), ["b1"]);

  // Search by note
  const byNote = DashboardUtils.filterPageGroups(groups, { query: "useEffect" });
  assert.equal(byNote.length, 1);
  assert.deepEqual(byNote[0].annotations.map((a) => a.id), ["a1"]);

  // Search by URL includes all annotations in that group when color is "all"
  const byUrl = DashboardUtils.filterPageGroups(groups, { query: "REACT-GUIDE" });
  assert.equal(byUrl.length, 1);
  assert.equal(byUrl[0].url, "https://alpha.example.test/docs/react-guide");
  assert.deepEqual(byUrl[0].annotations.map((a) => a.id), ["a1", "a2", "a3"]);

  // Query matching both URL on group 1 and note on group 2
  const acrossGroups = DashboardUtils.filterPageGroups(groups, { query: "react" });
  assert.equal(acrossGroups.length, 2);
  assert.deepEqual(acrossGroups[0].annotations.map((a) => a.id), ["a1", "a2", "a3"]);
  assert.deepEqual(acrossGroups[1].annotations.map((a) => a.id), ["b2"]);
});

test("DashboardUtils.filterPageGroups filters by color, combines with URL/query, treats unknown as yellow, and never mutates input", () => {
  const groups = createSampleGroups();
  const snapshot = structuredClone(groups);

  // Color filter: yellow includes unknown color ("purple")
  const yellowOnly = DashboardUtils.filterPageGroups(groups, { color: "yellow" });
  assert.equal(yellowOnly.length, 1);
  assert.deepEqual(yellowOnly[0].annotations.map((a) => a.id), ["a1", "a3"]);

  // Color filter: mint
  const mintOnly = DashboardUtils.filterPageGroups(groups, { color: "mint" });
  assert.equal(mintOnly.length, 2);
  assert.deepEqual(mintOnly[0].annotations.map((a) => a.id), ["a2"]);
  assert.deepEqual(mintOnly[1].annotations.map((a) => a.id), ["b2"]);

  // Color filter: coral
  const coralOnly = DashboardUtils.filterPageGroups(groups, { color: "coral" });
  assert.equal(coralOnly.length, 1);
  assert.deepEqual(coralOnly[0].annotations.map((a) => a.id), ["b1"]);

  // Combined URL match + color filter MUST still respect color filter
  const urlAndMint = DashboardUtils.filterPageGroups(groups, {
    query: "react-guide",
    color: "mint"
  });
  assert.equal(urlAndMint.length, 1);
  assert.equal(urlAndMint[0].url, "https://alpha.example.test/docs/react-guide");
  assert.deepEqual(urlAndMint[0].annotations.map((a) => a.id), ["a2"]);

  // URL matches group 1, but group 1 has no coral annotations -> group must be dropped
  const urlAndCoral = DashboardUtils.filterPageGroups(groups, {
    query: "react-guide",
    color: "coral"
  });
  assert.deepEqual(urlAndCoral, []);

  // Combined text/note query + color filter
  const noteAndMint = DashboardUtils.filterPageGroups(groups, {
    query: "react",
    color: "mint"
  });
  assert.equal(noteAndMint.length, 2);
  assert.deepEqual(noteAndMint[0].annotations.map((a) => a.id), ["a2"]);
  assert.deepEqual(noteAndMint[1].annotations.map((a) => a.id), ["b2"]);

  // Input groups and nested arrays were not mutated
  assert.deepEqual(groups, snapshot);
  assert.notEqual(yellowOnly[0], groups[0]);
  assert.notEqual(yellowOnly[0].annotations, groups[0].annotations);
});

test("DashboardUtils.formatMarkdown renders multi-page, multi-line blockquotes, notes, color labels, and empty groups", () => {
  const exportedAt = "2026-04-10T12:30:45.000Z";
  const groups = [
    {
      url: "https://example.test/page-1",
      annotations: [
        {
          id: "1",
          text: "First line\nSecond line\nThird line",
          note: "Line A of note\nLine B of note",
          color: "yellow"
        },
        {
          id: "2",
          text: "Annotation without a note",
          note: "",
          color: "mint"
        }
      ]
    },
    {
      url: "https://example.test/page-2",
      annotations: [
        {
          id: "3",
          text: "Coral excerpt",
          note: "Remember this",
          color: "coral"
        },
        {
          id: "4",
          text: "Unknown color excerpt",
          color: "unknown-color"
        }
      ]
    }
  ];

  const md = DashboardUtils.formatMarkdown(groups, {
    exportedAt,
    query: "example",
    color: "all"
  });

  assert.match(md, /^# light-bulb 标记导出/m);
  assert.ok(md.includes(exportedAt), "should include exportedAt timestamp");
  assert.ok(md.includes("example"), "should include active search query in metadata");
  assert.ok(md.includes("## https://example.test/page-1"));
  assert.ok(md.includes("## https://example.test/page-2"));

  // Multi-line blockquote prefixes every line with "> "
  assert.ok(md.includes("> First line\n> Second line\n> Third line"));

  // Notes present when non-empty (preserving line breaks)
  assert.ok(md.includes("Line A of note"));
  assert.ok(md.includes("Line B of note"));
  assert.ok(md.includes("Remember this"));

  // Color labels rendered for all 3 colors
  assert.ok(md.includes("黄色"));
  assert.ok(md.includes("薄荷绿"));
  assert.ok(md.includes("珊瑚红"));

  // Empty note omitted cleanly (check section for annotation #2 has no note content/prefix)
  const secondItemStart = md.indexOf("Annotation without a note");
  const page2Start = md.indexOf("## https://example.test/page-2");
  assert.ok(secondItemStart !== -1 && page2Start > secondItemStart);
  const secondItemSegment = md.slice(secondItemStart, page2Start);
  assert.doesNotMatch(secondItemSegment, /笔记[:：]/);

  // Empty groups handled cleanly without throwing
  const emptyMd = DashboardUtils.formatMarkdown([], { exportedAt, query: "", color: "coral" });
  assert.equal(typeof emptyMd, "string");
  assert.match(emptyMd, /^# light-bulb 标记导出/m);
  assert.ok(emptyMd.includes("珊瑚红") || emptyMd.includes("coral"));
  assert.ok(emptyMd.length > 20);
});

test("DashboardUtils.formatJson produces valid structured JSON for populated and empty groups", () => {
  const exportedAtDate = new Date("2026-04-10T12:30:45.000Z");
  const groups = createSampleGroups();
  const snapshot = structuredClone(groups);

  const jsonText = DashboardUtils.formatJson(groups, {
    exportedAt: exportedAtDate,
    query: "  hooks  ",
    color: "yellow"
  });
  const parsed = JSON.parse(jsonText);

  assert.equal(parsed.exportedAt, "2026-04-10T12:30:45.000Z");
  assert.equal(parsed.totalPages, 2);
  assert.equal(parsed.totalAnnotations, 5);
  assert.deepEqual(parsed.filters, { query: "hooks", color: "yellow" });
  assert.equal(parsed.pages.length, 2);
  assert.equal(parsed.pages[0].url, groups[0].url);
  assert.deepEqual(parsed.pages[0].annotations, groups[0].annotations);
  assert.equal(parsed.pages[1].url, groups[1].url);
  assert.deepEqual(parsed.pages[1].annotations, groups[1].annotations);

  // Ensure input wasn't mutated
  assert.deepEqual(groups, snapshot);

  // Empty groups
  const emptyParsed = JSON.parse(
    DashboardUtils.formatJson([], { exportedAt: "2026-04-10T00:00:00.000Z" })
  );
  assert.equal(emptyParsed.exportedAt, "2026-04-10T00:00:00.000Z");
  assert.equal(emptyParsed.totalPages, 0);
  assert.equal(emptyParsed.totalAnnotations, 0);
  assert.deepEqual(emptyParsed.filters, { query: "", color: "all" });
  assert.deepEqual(emptyParsed.pages, []);
});

test("DashboardUtils.buildExportFilename formats UTC timestamps for md, markdown, and json", () => {
  const date1 = new Date("2026-01-05T04:07:09.000Z");
  assert.equal(DashboardUtils.buildExportFilename("md", date1), "light-bulb-marks-20260105-040709.md");
  assert.equal(
    DashboardUtils.buildExportFilename("markdown", date1),
    "light-bulb-marks-20260105-040709.md"
  );
  assert.equal(
    DashboardUtils.buildExportFilename("json", date1),
    "light-bulb-marks-20260105-040709.json"
  );

  // Boundary UTC timestamp (ensures UTC rather than local timezone offset is used)
  const date2 = new Date("2026-12-31T23:59:58.000Z");
  assert.equal(
    DashboardUtils.buildExportFilename("json", date2),
    "light-bulb-marks-20261231-235958.json"
  );
});

// =============================================================================
// B. Dashboard UI integration tests (JSDOM)
// =============================================================================

test("dashboard initial load renders groups, items, count, and enables export buttons", async () => {
  const initial = {
    ...createSampleStorage(),
    "unrelated-key": [{ id: "ignored", text: "Should not appear" }],
    "page-marker:https://empty.example.test/none": []
  };
  const { dom } = await createDashboard(initial);
  try {
    const doc = dom.window.document;

    // Verify script loading order and MV3 CSP compliance (no inline scripts)
    const scripts = [...doc.querySelectorAll("script")];
    assert.deepEqual(
      scripts.map((s) => s.getAttribute("src")),
      ["dashboard-utils.js", "dashboard.js"]
    );
    assert.ok(scripts.every((s) => s.textContent.trim() === ""));

    const groups = [...doc.querySelectorAll("details.group")];
    assert.equal(groups.length, 2);
    assert.equal(groups[0].querySelector(".domain").textContent, "alpha.example.test");
    assert.equal(groups[1].querySelector(".domain").textContent, "beta.example.test");

    assert.equal(getRenderedExcerpts(dom).length, 5);
    assert.match(doc.querySelector("#count").textContent, /5.*2/);

    // Export buttons enabled
    assert.equal(doc.querySelector("#export-md").disabled, false);
    assert.equal(doc.querySelector("#export-json").disabled, false);

    // Default color filter state
    const allBtn = doc.querySelector('#color-filters .color-filter[data-color="all"]');
    const otherBtns = [...doc.querySelectorAll('#color-filters .color-filter:not([data-color="all"])')];
    assert.equal(allBtn.getAttribute("aria-pressed"), "true");
    assert.equal(otherBtns.length, 3);
    for (const btn of otherBtns) {
      assert.equal(btn.getAttribute("aria-pressed"), "false");
    }
  } finally {
    dom.window.close();
  }
});

test("dashboard empty storage shows empty state and disables export buttons", async () => {
  const { dom } = await createDashboard({});
  try {
    const doc = dom.window.document;

    assert.equal(doc.querySelectorAll("details.group").length, 0);
    assert.ok(doc.querySelector("#groups .empty"));
    assert.match(doc.querySelector("#count").textContent, /0/);
    assert.equal(doc.querySelector("#export-md").disabled, true);
    assert.equal(doc.querySelector("#export-json").disabled, true);
  } finally {
    dom.window.close();
  }
});

test("dashboard search filters by text, note, and URL, and handles no-match state", async () => {
  const { dom } = await createDashboard(createSampleStorage());
  try {
    const doc = dom.window.document;

    // Filter by text
    setSearchValue(dom, "Subgrid");
    assert.deepEqual(getRenderedExcerpts(dom), ["Subgrid aligns nested tracks cleanly"]);
    assert.equal(doc.querySelectorAll("details.group").length, 1);
    assert.equal(doc.querySelector("details.group").open, true);
    assert.equal(doc.querySelector("#export-md").disabled, false);
    assert.equal(doc.querySelector("#export-json").disabled, false);

    // Filter by note
    setSearchValue(dom, "useEffect");
    assert.deepEqual(getRenderedExcerpts(dom), ["Hooks let you reuse stateful logic"]);

    // Filter by URL
    setSearchValue(dom, "beta.example.test");
    assert.deepEqual(getRenderedExcerpts(dom), [
      "Subgrid aligns nested tracks cleanly",
      "Fractional units distribute remaining space"
    ]);
    assert.equal(doc.querySelector("details.group").open, true);

    // No match shows empty message and disables export buttons
    setSearchValue(dom, "nonexistent-needle-xyz");
    assert.equal(getRenderedExcerpts(dom).length, 0);
    const emptyEl = doc.querySelector("#groups .empty");
    assert.ok(emptyEl);
    assert.match(emptyEl.textContent, /没有|匹配/);
    assert.equal(doc.querySelector("#export-md").disabled, true);
    assert.equal(doc.querySelector("#export-json").disabled, true);

    // Clearing search restores everything
    setSearchValue(dom, "");
    assert.equal(getRenderedExcerpts(dom).length, 5);
    assert.equal(doc.querySelector("#export-md").disabled, false);
    assert.equal(doc.querySelector("#export-json").disabled, false);
  } finally {
    dom.window.close();
  }
});

test("dashboard color filter buttons update aria-pressed, auto-expand, combine with search, and restore on all", async () => {
  const { dom } = await createDashboard(createSampleStorage());
  try {
    const doc = dom.window.document;
    const btnAll = doc.querySelector('.color-filter[data-color="all"]');
    const btnYellow = doc.querySelector('.color-filter[data-color="yellow"]');
    const btnMint = doc.querySelector('.color-filter[data-color="mint"]');
    const btnCoral = doc.querySelector('.color-filter[data-color="coral"]');

    // Click mint
    btnMint.click();
    assert.equal(btnMint.getAttribute("aria-pressed"), "true");
    assert.equal(btnAll.getAttribute("aria-pressed"), "false");
    assert.equal(btnYellow.getAttribute("aria-pressed"), "false");
    assert.equal(btnCoral.getAttribute("aria-pressed"), "false");
    assert.deepEqual(getRenderedExcerpts(dom), [
      "Concurrent rendering improves responsiveness",
      "Fractional units distribute remaining space"
    ]);
    const mintGroups = [...doc.querySelectorAll("details.group")];
    assert.equal(mintGroups.length, 2);
    assert.ok(mintGroups.every((g) => g.open === true), "color filter should auto-expand matching groups");

    // Combine mint + search by URL ("react-guide")
    setSearchValue(dom, "react-guide");
    assert.deepEqual(getRenderedExcerpts(dom), ["Concurrent rendering improves responsiveness"]);
    assert.equal(doc.querySelector("#export-md").disabled, false);

    // Switch to coral while URL search is "react-guide" -> 0 matches
    btnCoral.click();
    assert.equal(btnCoral.getAttribute("aria-pressed"), "true");
    assert.equal(btnMint.getAttribute("aria-pressed"), "false");
    assert.equal(getRenderedExcerpts(dom).length, 0);
    assert.ok(doc.querySelector("#groups .empty"));
    assert.equal(doc.querySelector("#export-md").disabled, true);
    assert.equal(doc.querySelector("#export-json").disabled, true);

    // Clear search and click yellow -> includes both yellow and unknown ("purple") fallback
    setSearchValue(dom, "");
    btnYellow.click();
    assert.equal(btnYellow.getAttribute("aria-pressed"), "true");
    assert.deepEqual(getRenderedExcerpts(dom), [
      "Hooks let you reuse stateful logic",
      "Legacy annotation without valid color"
    ]);

    // Click all -> restores all 5 annotations
    btnAll.click();
    assert.equal(btnAll.getAttribute("aria-pressed"), "true");
    assert.equal(btnYellow.getAttribute("aria-pressed"), "false");
    assert.equal(getRenderedExcerpts(dom).length, 5);
    assert.equal(doc.querySelector("#export-md").disabled, false);
    assert.equal(doc.querySelector("#export-json").disabled, false);
  } finally {
    dom.window.close();
  }
});

test("dashboard #export-md downloads Markdown matching only currently filtered items and revokes object URL", async () => {
  const { dom, downloads, revokedUrls } = await createDashboard(createSampleStorage());
  try {
    const doc = dom.window.document;

    // Filter to coral only (1 item on beta.example.test)
    doc.querySelector('.color-filter[data-color="coral"]').click();
    doc.querySelector("#export-md").click();

    assert.equal(downloads.length, 1);
    const dl = downloads[0];
    assert.match(dl.download, /^light-bulb-marks-\d{8}-\d{6}\.md$/);
    assert.ok(dl.href.startsWith("blob:test-"));
    assert.ok(dl.blob, "should create a Blob for Markdown export");
    assert.match(dl.blob.type, /^text\/markdown/i);
    assert.deepEqual(revokedUrls, [dl.href]);

    const content = await readBlobText(dom.window, dl.blob);
    assert.match(content, /^# light-bulb 标记导出/m);
    assert.ok(content.includes("https://beta.example.test/blog/css-grid"));
    assert.ok(content.includes("Subgrid aligns nested tracks cleanly"));
    assert.ok(content.includes("Great for card layouts"));
    assert.ok(content.includes("珊瑚红"));

    // Filtered-out items must NOT appear in exported Markdown
    assert.ok(!content.includes("https://alpha.example.test/docs/react-guide"));
    assert.ok(!content.includes("Hooks let you reuse stateful logic"));
    assert.ok(!content.includes("Fractional units distribute remaining space"));
  } finally {
    dom.window.close();
  }
});

test("dashboard #export-json downloads parseable JSON matching only currently filtered items and revokes object URL", async () => {
  const { dom, downloads, revokedUrls } = await createDashboard(createSampleStorage());
  try {
    const doc = dom.window.document;

    // Combine search ("react") + color ("mint") -> 2 items across 2 pages (a2 and b2)
    setSearchValue(dom, "react");
    doc.querySelector('.color-filter[data-color="mint"]').click();
    doc.querySelector("#export-json").click();

    assert.equal(downloads.length, 1);
    const dl = downloads[0];
    assert.match(dl.download, /^light-bulb-marks-\d{8}-\d{6}\.json$/);
    assert.ok(dl.href.startsWith("blob:test-"));
    assert.ok(dl.blob, "should create a Blob for JSON export");
    assert.match(dl.blob.type, /^application\/json/i);
    assert.deepEqual(revokedUrls, [dl.href]);

    const raw = await readBlobText(dom.window, dl.blob);
    const parsed = JSON.parse(raw);

    assert.equal(typeof parsed.exportedAt, "string");
    assert.equal(parsed.totalPages, 2);
    assert.equal(parsed.totalAnnotations, 2);
    assert.deepEqual(parsed.filters, { query: "react", color: "mint" });
    assert.deepEqual(
      parsed.pages.map((p) => ({ url: p.url, ids: p.annotations.map((a) => a.id) })),
      [
        { url: "https://alpha.example.test/docs/react-guide", ids: ["a2"] },
        { url: "https://beta.example.test/blog/css-grid", ids: ["b2"] }
      ]
    );
  } finally {
    dom.window.close();
  }
});

test("dashboard regression: editing/saving/canceling a note updates storage and UI", async () => {
  const storageKey = "page-marker:https://alpha.example.test/docs/react-guide";
  const { dom, stored } = await createDashboard({
    [storageKey]: [
      {
        id: "a1",
        text: "Hooks let you reuse stateful logic",
        note: "Initial note",
        color: "yellow",
        style: "highlight"
      }
    ]
  });
  try {
    const doc = dom.window.document;
    const item = doc.querySelector(".item");
    const editBtn = item.querySelector(".edit-note");
    const editor = item.querySelector(".note-editor");
    const cancelBtn = [...item.querySelectorAll(".note-actions button")].find(
      (btn) => !btn.classList.contains("save-note")
    );

    // Cancel edit restores value without saving
    editBtn.click();
    assert.equal(item.classList.contains("editing"), true);
    editor.value = "Discarded draft";
    cancelBtn.click();
    assert.equal(item.classList.contains("editing"), false);
    assert.equal(stored[storageKey][0].note, "Initial note");

    // Save edit updates storage and re-rendered DOM
    editBtn.click();
    editor.value = "  Updated persistent note  ";
    item.querySelector(".save-note").click();
    await flushAsync();

    assert.equal(stored[storageKey][0].note, "Updated persistent note");
    assert.equal(doc.querySelector(".item .note").textContent, "Updated persistent note");
    assert.equal(doc.querySelector(".item").classList.contains("editing"), false);
  } finally {
    dom.window.close();
  }
});

test("dashboard regression: deleting annotations removes from storage and UI, and cleans up empty keys", async () => {
  const storageKey = "page-marker:https://beta.example.test/blog/css-grid";
  const { dom, stored } = await createDashboard({
    [storageKey]: [
      { id: "b1", text: "First item", note: "", color: "coral", style: "highlight" },
      { id: "b2", text: "Second item", note: "", color: "mint", style: "highlight" }
    ]
  });
  try {
    const doc = dom.window.document;

    // Delete first annotation
    doc.querySelectorAll(".item .delete")[0].click();
    await flushAsync();

    assert.equal(stored[storageKey].length, 1);
    assert.equal(stored[storageKey][0].id, "b2");
    assert.deepEqual(getRenderedExcerpts(dom), ["Second item"]);
    assert.equal(doc.querySelector("#export-md").disabled, false);

    // Delete last remaining annotation -> storage key removed, empty state shown, exports disabled
    doc.querySelector(".item .delete").click();
    await flushAsync();

    assert.equal(storageKey in stored, false);
    assert.equal(getRenderedExcerpts(dom).length, 0);
    assert.ok(doc.querySelector("#groups .empty"));
    assert.equal(doc.querySelector("#export-md").disabled, true);
    assert.equal(doc.querySelector("#export-json").disabled, true);
  } finally {
    dom.window.close();
  }
});

test("dashboard regression: storage.onChanged reloads dashboard for local page-marker changes only", async () => {
  const storageKey = "page-marker:https://gamma.example.test/article";
  const { dom, stored, triggerStorageChange } = await createDashboard({});
  try {
    const doc = dom.window.document;
    assert.equal(getRenderedExcerpts(dom).length, 0);
    assert.equal(doc.querySelector("#export-md").disabled, true);

    // Add data to backing store, then fire unrelated / non-local events first (should not reload)
    stored[storageKey] = [
      { id: "g1", text: "Synced from content script", note: "Fresh note", color: "mint" }
    ];
    await triggerStorageChange({ [storageKey]: { newValue: stored[storageKey] } }, "sync");
    assert.equal(getRenderedExcerpts(dom).length, 0);

    await triggerStorageChange({ "other-key": { newValue: 123 } }, "local");
    assert.equal(getRenderedExcerpts(dom).length, 0);

    // Fire matching local page-marker change -> reloads dashboard
    await triggerStorageChange({ [storageKey]: { newValue: stored[storageKey] } }, "local");
    assert.deepEqual(getRenderedExcerpts(dom), ["Synced from content script"]);
    assert.equal(doc.querySelector(".item .note").textContent, "Fresh note");
    assert.equal(doc.querySelector("#export-md").disabled, false);
    assert.equal(doc.querySelector("#export-json").disabled, false);
  } finally {
    dom.window.close();
  }
});
