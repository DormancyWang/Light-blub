const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");

const annotationStoreScript = fs.readFileSync(path.join(__dirname, "annotation-store.js"), "utf8");
const textMatcherScript = fs.readFileSync(path.join(__dirname, "text-matcher.js"), "utf8");
const annotationRendererScript = fs.readFileSync(path.join(__dirname, "annotation-renderer.js"), "utf8");
const contentUIScript = fs.readFileSync(path.join(__dirname, "content-ui.js"), "utf8");
const contentScript = fs.readFileSync(path.join(__dirname, "content-new.js"), "utf8");

function createPage(body, initialStored = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, {
    runScripts: "outside-only",
    url: "https://example.test/article"
  });
  const stored = { ...initialStored };
  const changeListeners = [];
  dom.window.chrome = {
    runtime: { id: "test-extension" },
    storage: {
      local: {
        async get(defaults) {
          return { ...defaults, ...stored };
        },
        async set(values) {
          Object.assign(stored, values);
        },
        async remove(key) {
          delete stored[key];
        }
      },
      onChanged: {
        addListener(listener) {
          changeListeners.push(listener);
        }
      }
    }
  };
  let uuidCounter = 0;
  Object.defineProperty(dom.window.crypto, "randomUUID", {
    value: () => `test-marker-${++uuidCounter}`
  });
  dom.window.Range.prototype.getBoundingClientRect = () => ({ right: 10, bottom: 10 });
  dom.window.eval(annotationStoreScript);
  dom.window.eval(textMatcherScript);
  dom.window.eval(annotationRendererScript);
  dom.window.eval(contentUIScript);
  dom.window.eval(contentScript);
  function emitStorageChange(changes, areaName = "local") {
    for (const listener of changeListeners) {
      listener(changes, areaName);
    }
  }
  return { dom, stored, emitStorageChange };
}

async function markText(dom, textNode, start, end) {
  const range = dom.window.document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, end);
  const selection = dom.window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  dom.window.document.dispatchEvent(new dom.window.MouseEvent("mouseup", { bubbles: true }));
  dom.window.document.querySelector("#page-marker-notes-host").shadowRoot
    .querySelector('.swatch[data-color="yellow"]').click();
  await new Promise((resolve) => setImmediate(resolve));
}

test("marks selected text in regular page content", async () => {
  const { dom } = createPage("<p>ordinary text</p>");
  const textNode = dom.window.document.querySelector("p").firstChild;

  await markText(dom, textNode, 0, 8);

  assert.equal(dom.window.document.querySelector(".page-marker-highlight")?.textContent, "ordinary");
  dom.window.close();
});

test("does not mark text inside contenteditable regions", async () => {
  const { dom } = createPage('<div contenteditable="true">editable text</div>');
  const textNode = dom.window.document.querySelector("[contenteditable]").firstChild;

  await markText(dom, textNode, 0, 8);

  assert.equal(dom.window.document.querySelector(".page-marker-highlight"), null);
  dom.window.close();
});

test("restores a selection using context from adjacent text nodes", async () => {
  const body = "<p>Before <strong>SELECT</strong> after</p>";
  const { dom, stored } = createPage(body);
  const selectedText = dom.window.document.querySelector("strong").firstChild;

  await markText(dom, selectedText, 0, 6);
  const annotation = stored["page-marker:https://example.test/article"][0];
  assert.equal(annotation.prefix, "Before ");
  assert.equal(annotation.suffix, " after");
  dom.window.close();

  const restored = createPage(body, stored);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(restored.dom.window.document.querySelector(".page-marker-highlight")?.textContent, "SELECT");
  restored.dom.window.close();
});

test("restores multiple annotations in the same text node across offset 0, adjacent, and shuffled order", async () => {
  const storageKey = "page-marker:https://example.test/article";
  const body = "<p>AlphaBeta Gamma Delta</p>";

  const { dom, stored } = createPage(body);
  try {
    // 等待初始化 store.load() 完成，模拟页面加载完毕后再进行多次标注
    await new Promise((resolve) => setImmediate(resolve));

    // 依次在同一个文本节点（及其分割后的节点）上创建多条标注：
    // 1) 从偏移 0 开始的 "Alpha"
    // 2) 紧邻的 "Beta"
    // 3) 后部的 "Delta"
    const p = dom.window.document.querySelector("p");
    await markText(dom, p.firstChild, 0, 5); // "Alpha"
    await markText(dom, p.lastChild, 0, 4); // "Beta"（紧邻 "Alpha"）
    await markText(dom, p.lastChild, 7, 12); // "Delta"

    const saved = stored[storageKey];
    assert.equal(saved.length, 3);
    assert.deepEqual(
      Array.from(saved, (item) => item.text),
      ["Alpha", "Beta", "Delta"]
    );
    assert.equal(new Set(Array.from(saved, (item) => item.id)).size, 3);
  } finally {
    dom.window.close();
  }

  // 按乱序保存顺序重载恢复：[Delta, Alpha, Beta]
  const shuffledStored = {
    [storageKey]: [stored[storageKey][2], stored[storageKey][0], stored[storageKey][1]]
  };

  const restored = createPage(body, shuffledStored);
  try {
    await new Promise((resolve) => setImmediate(resolve));

    const p = restored.dom.window.document.querySelector("p");
    const highlights = [...p.querySelectorAll(".page-marker-highlight")];

    assert.equal(p.textContent, "AlphaBeta Gamma Delta");
    assert.deepEqual(
      highlights.map((el) => el.textContent),
      ["Alpha", "Beta", "Delta"]
    );
    assert.equal(new Set(highlights.map((el) => el.dataset.markerId)).size, 3);
  } finally {
    restored.dom.window.close();
  }
});

test("restores mixed cross-node and single-node annotations in the same text flow", async () => {
  const storageKey = "page-marker:https://example.test/article";
  const body = "<p>One <strong>Two Three</strong> Four</p>";
  const initialStored = {
    [storageKey]: [
      {
        id: "cross-node",
        text: "One Two",
        prefix: "",
        suffix: " Three Four",
        color: "yellow",
        note: ""
      },
      {
        id: "same-node-after-cross",
        text: "Three",
        prefix: "One Two ",
        suffix: " Four",
        color: "mint",
        note: ""
      },
      {
        id: "tail-node",
        text: "Four",
        prefix: "One Two Three ",
        suffix: "",
        color: "coral",
        note: ""
      }
    ]
  };

  const restored = createPage(body, initialStored);
  try {
    await new Promise((resolve) => setImmediate(resolve));

    const p = restored.dom.window.document.querySelector("p");
    const highlights = [...p.querySelectorAll(".page-marker-highlight")];
    const byId = new Map();
    for (const el of highlights) {
      const id = el.dataset.markerId;
      byId.set(id, (byId.get(id) || "") + el.textContent);
    }

    assert.equal(p.textContent, "One Two Three Four");
    assert.equal(byId.get("cross-node"), "One Two");
    assert.equal(byId.get("same-node-after-cross"), "Three");
    assert.equal(byId.get("tail-node"), "Four");
  } finally {
    restored.dom.window.close();
  }
});

test("restores overlapping annotations in the same text node without losing text", async () => {
  const storageKey = "page-marker:https://example.test/article";
  const body = "<p>Alpha Beta Gamma</p>";
  const initialStored = {
    [storageKey]: [
      {
        id: "overlap-1",
        text: "Alpha Beta",
        prefix: "",
        suffix: " Gamma",
        color: "yellow",
        note: ""
      },
      {
        id: "overlap-2",
        text: "Beta Gamma",
        prefix: "Alpha ",
        suffix: "",
        color: "mint",
        note: ""
      }
    ]
  };

  const restored = createPage(body, initialStored);
  try {
    await new Promise((resolve) => setImmediate(resolve));

    const p = restored.dom.window.document.querySelector("p");
    const mark1 = [...p.querySelectorAll('.page-marker-highlight[data-marker-id="overlap-1"]')];
    const mark2 = [...p.querySelectorAll('.page-marker-highlight[data-marker-id="overlap-2"]')];

    assert.equal(p.textContent, "Alpha Beta Gamma");
    assert.equal(mark1.map((el) => el.textContent).join(""), "Alpha Beta");
    assert.equal(mark2.map((el) => el.textContent).join(""), "Beta Gamma");
  } finally {
    restored.dom.window.close();
  }
});

test("isolates malformed, empty, missing-anchor, and throwing annotations during restore", async () => {
  const storageKey = "page-marker:https://example.test/article";
  const body = "<p>First valid middle second valid end</p>";

  const throwingAnnotation = { id: "throws-on-access", color: "yellow", note: "" };
  Object.defineProperty(throwingAnnotation, "text", {
    enumerable: true,
    get() {
      throw new Error("corrupted annotation getter");
    }
  });

  const initialStored = {
    [storageKey]: [
      {
        id: "valid-1",
        text: "First valid",
        prefix: "",
        suffix: " middle second valid end",
        color: "yellow",
        note: ""
      },
      {
        id: "empty-text",
        text: "",
        prefix: "",
        suffix: "",
        color: "yellow",
        note: ""
      },
      {
        id: "missing-anchor",
        color: "mint",
        note: ""
      },
      {
        id: "not-found",
        text: "does not exist on page",
        prefix: "",
        suffix: "",
        color: "coral",
        note: ""
      },
      throwingAnnotation,
      {
        id: "valid-2",
        text: "second valid",
        prefix: "First valid middle ",
        suffix: " end",
        color: "mint",
        note: ""
      }
    ]
  };

  const restored = createPage(body, initialStored);
  const errors = [];
  const originalConsoleError = restored.dom.window.console.error;
  restored.dom.window.console.error = (...args) => errors.push(args);
  try {
    await new Promise((resolve) => setImmediate(resolve));

    const p = restored.dom.window.document.querySelector("p");
    const highlights = [...p.querySelectorAll(".page-marker-highlight")];

    assert.equal(p.textContent, "First valid middle second valid end");
    assert.deepEqual(
      highlights.map((el) => ({ id: el.dataset.markerId, text: el.textContent })),
      [
        { id: "valid-1", text: "First valid" },
        { id: "valid-2", text: "second valid" }
      ]
    );
    assert.equal(errors.length, 1);
    assert.equal(errors[0][0], "Failed to restore annotation:");
    assert.equal(errors[0][1], "throws-on-access");
  } finally {
    restored.dom.window.console.error = originalConsoleError;
    restored.dom.window.close();
  }
});

test("TextMatcher.findRange matches overlapping prefix candidates using context", () => {
  const { dom } = createPage("<p>ababab</p>");
  try {
    const matcher = new dom.window.PageMarkerTextMatcher("page-marker-notes-host");
    const textNode = dom.window.document.querySelector("p").firstChild;

    // 在 "ababab" 中通过前文 "ab" 定位第二个 "abab"（偏移 2..6）
    const secondRange = matcher.findRange({
      text: "abab",
      prefix: "ab",
      suffix: ""
    });
    assert.ok(secondRange);
    assert.equal(secondRange.toString(), "abab");
    assert.equal(secondRange.startContainer, textNode);
    assert.equal(secondRange.startOffset, 2);
    assert.equal(secondRange.endOffset, 6);
  } finally {
    dom.window.close();
  }

  // 在 "abababab" 中通过前后文定位中间的 "abab"（偏移 2..6）
  const { dom: middleDom } = createPage("<p>abababab</p>");
  try {
    const matcher = new middleDom.window.PageMarkerTextMatcher("page-marker-notes-host");
    const textNode = middleDom.window.document.querySelector("p").firstChild;

    const middleRange = matcher.findRange({
      text: "abab",
      prefix: "ab",
      suffix: "ab"
    });
    assert.ok(middleRange);
    assert.equal(middleRange.toString(), "abab");
    assert.equal(middleRange.startContainer, textNode);
    assert.equal(middleRange.startOffset, 2);
    assert.equal(middleRange.endOffset, 6);
  } finally {
    middleDom.window.close();
  }
});

test("TextMatcher.findRange returns null immediately for empty or invalid anchor", () => {
  const { dom } = createPage("<p>ababab</p>");
  try {
    const matcher = new dom.window.PageMarkerTextMatcher("page-marker-notes-host");

    assert.equal(matcher.findRange(null), null);
    assert.equal(matcher.findRange(undefined), null);
    assert.equal(matcher.findRange({}), null);
    assert.equal(matcher.findRange({ text: "", prefix: "", suffix: "" }), null);
    assert.equal(matcher.findRange({ text: 123, prefix: "", suffix: "" }), null);
  } finally {
    dom.window.close();
  }
});

test("AnnotationRenderer.render rejects collapsed ranges and avoids empty split text nodes", () => {
  const { dom } = createPage("<p>boundary text</p>");
  try {
    const matcher = new dom.window.PageMarkerTextMatcher("page-marker-notes-host");
    const renderer = new dom.window.PageMarkerAnnotationRenderer(
      "page-marker-notes-host",
      { yellow: "#ffe36e" },
      matcher
    );
    const p = dom.window.document.querySelector("p");
    const textNode = p.firstChild;

    // 空选区（collapsed range）应返回 false 且不写入 markCache
    const collapsed = dom.window.document.createRange();
    collapsed.setStart(textNode, 3);
    collapsed.setEnd(textNode, 3);
    assert.equal(
      renderer.render({ id: "collapsed-id", color: "yellow", note: "" }, collapsed),
      false
    );
    assert.equal(renderer.getMarks("collapsed-id").size, 0);
    assert.equal(p.querySelector(".page-marker-highlight"), null);

    // 偏移 0 到节点末尾的完整区间不应产生空文本子节点
    const fullRange = dom.window.document.createRange();
    fullRange.setStart(textNode, 0);
    fullRange.setEnd(textNode, textNode.length);
    assert.equal(
      renderer.render({ id: "full-id", color: "yellow", note: "" }, fullRange),
      true
    );
    assert.equal(p.textContent, "boundary text");
    const emptyTextNodes = [...p.childNodes].filter(
      (n) => n.nodeType === dom.window.Node.TEXT_NODE && n.nodeValue === ""
    );
    assert.equal(emptyTextNodes.length, 0);
  } finally {
    dom.window.close();
  }
});

test("cross-tab external add renders new highlights to DOM without duplicating existing marks", async () => {
  const storageKey = "page-marker:https://example.test/article";
  const existing = {
    id: "existing-1",
    text: "Alpha",
    prefix: "",
    suffix: " Beta Gamma",
    color: "yellow",
    note: "existing note"
  };
  const externalOne = {
    id: "external-2",
    text: "Beta",
    prefix: "Alpha ",
    suffix: " Gamma",
    color: "mint",
    note: "from tab B"
  };
  const externalTwo = {
    id: "external-3",
    text: "Gamma",
    prefix: "Alpha Beta ",
    suffix: "",
    color: "coral",
    note: ""
  };
  const brokenExternal = { id: "broken-external", color: "yellow", note: "" };
  Object.defineProperty(brokenExternal, "text", {
    enumerable: true,
    get() {
      throw new Error("corrupted external getter");
    }
  });

  const { dom, emitStorageChange } = createPage("<p>Alpha Beta Gamma</p>", {
    [storageKey]: [existing]
  });
  const errors = [];
  const originalConsoleError = dom.window.console.error;
  dom.window.console.error = (...args) => errors.push(args);

  try {
    await new Promise((resolve) => setImmediate(resolve));

    // 初始已渲染 existing-1
    assert.equal(dom.window.document.querySelectorAll('.page-marker-highlight[data-marker-id="existing-1"]').length, 1);

    // 忽略非 local 区域的变更
    emitStorageChange({ [storageKey]: { newValue: [existing, externalOne] } }, "sync");
    assert.equal(dom.window.document.querySelector('.page-marker-highlight[data-marker-id="external-2"]'), null);

    // 触发外部新增（包含已存在项、同一文本节点上的多条新增项、以及一条会抛错的损坏项）
    emitStorageChange({
      [storageKey]: {
        oldValue: [existing],
        newValue: [existing, brokenExternal, externalOne, externalTwo]
      }
    });

    const p = dom.window.document.querySelector("p");
    const highlights = [...p.querySelectorAll(".page-marker-highlight")];

    assert.equal(p.textContent, "Alpha Beta Gamma");
    assert.deepEqual(
      highlights.map((el) => ({ id: el.dataset.markerId, text: el.textContent })),
      [
        { id: "existing-1", text: "Alpha" },
        { id: "external-2", text: "Beta" },
        { id: "external-3", text: "Gamma" }
      ]
    );
    // 已有标注不被重复包裹，新增带笔记标注有 data-has-note
    assert.equal(p.querySelectorAll('.page-marker-highlight[data-marker-id="existing-1"]').length, 1);
    assert.equal(
      p.querySelector('.page-marker-highlight[data-marker-id="external-2"]').dataset.hasNote,
      "true"
    );
    assert.equal(errors.some((args) => args[0] === "Failed to render external annotation:" && args[1] === "broken-external"), true);

    // 重复收到相同数据不应重复包裹
    emitStorageChange({
      [storageKey]: {
        newValue: [existing, externalOne, externalTwo]
      }
    });
    assert.equal(p.querySelectorAll(".page-marker-highlight").length, 3);
  } finally {
    dom.window.console.error = originalConsoleError;
    dom.window.close();
  }
});

test("cross-tab external update refreshes open popover note, editor, and color buttons", async () => {
  const storageKey = "page-marker:https://example.test/article";
  const initial = {
    id: "ann-1",
    text: "important",
    prefix: "Some ",
    suffix: " text",
    color: "yellow",
    note: "old note"
  };

  const { dom, emitStorageChange } = createPage("<p>Some important text</p>", {
    [storageKey]: [initial]
  });

  try {
    await new Promise((resolve) => setImmediate(resolve));

    const mark = dom.window.document.querySelector('.page-marker-highlight[data-marker-id="ann-1"]');
    assert.ok(mark);
    mark.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true, clientX: 20, clientY: 20 }));

    const shadow = dom.window.document.querySelector("#page-marker-notes-host").shadowRoot;
    const popover = shadow.querySelector(".note-popover");
    const popoverNote = shadow.querySelector(".popover-note");
    const popoverEditor = shadow.querySelector(".popover-editor");
    const yellowBtn = shadow.querySelector('.note-color[data-color="yellow"]');
    const mintBtn = shadow.querySelector('.note-color[data-color="mint"]');
    const coralBtn = shadow.querySelector('.note-color[data-color="coral"]');

    assert.equal(popover.classList.contains("visible"), true);
    assert.equal(popoverNote.textContent, "old note");
    assert.equal(popoverEditor.value, "old note");
    assert.equal(yellowBtn.getAttribute("aria-pressed"), "true");

    // 外部更新 note 和 color（非编辑态）
    const updated1 = { ...initial, color: "mint", note: "updated from dashboard" };
    emitStorageChange({ [storageKey]: { oldValue: [initial], newValue: [updated1] } });

    assert.equal(popoverNote.textContent, "updated from dashboard");
    assert.equal(popoverEditor.value, "updated from dashboard");
    assert.equal(yellowBtn.getAttribute("aria-pressed"), "false");
    assert.equal(mintBtn.getAttribute("aria-pressed"), "true");
    assert.equal(mark.style.backgroundColor, "rgb(159, 227, 193)");
    assert.equal(mark.dataset.hasNote, "true");

    // 外部清空 note -> 显示默认文案并移除笔记指示器
    const updated2 = { ...updated1, note: "" };
    emitStorageChange({ [storageKey]: { oldValue: [updated1], newValue: [updated2] } });

    assert.equal(popoverNote.textContent, "没有附加笔记。");
    assert.equal(popoverEditor.value, "");
    assert.equal(mark.hasAttribute("data-has-note"), false);

    // 处于编辑态时，外部更新应刷新 .popover-note 和颜色按钮，但不覆盖正在编辑的草稿
    shadow.querySelector(".edit-note").click();
    popoverEditor.value = "local draft";
    const updated3 = { ...updated2, color: "coral", note: "remote edit" };
    emitStorageChange({ [storageKey]: { oldValue: [updated2], newValue: [updated3] } });

    assert.equal(popoverNote.textContent, "remote edit");
    assert.equal(popoverEditor.value, "local draft");
    assert.equal(coralBtn.getAttribute("aria-pressed"), "true");
  } finally {
    dom.window.close();
  }
});

test("cross-tab external delete removes highlight and closes open popover", async () => {
  const storageKey = "page-marker:https://example.test/article";
  const ann1 = {
    id: "del-1",
    text: "Alpha",
    prefix: "",
    suffix: " Beta",
    color: "yellow",
    note: "note 1"
  };
  const ann2 = {
    id: "keep-2",
    text: "Beta",
    prefix: "Alpha ",
    suffix: "",
    color: "mint",
    note: ""
  };

  const { dom, emitStorageChange } = createPage("<p>Alpha Beta</p>", {
    [storageKey]: [ann1, ann2]
  });

  try {
    await new Promise((resolve) => setImmediate(resolve));

    const p = dom.window.document.querySelector("p");
    const mark1 = p.querySelector('.page-marker-highlight[data-marker-id="del-1"]');
    assert.ok(mark1);

    // 打开浮窗并进入编辑态
    mark1.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true, clientX: 15, clientY: 15 }));
    const shadow = dom.window.document.querySelector("#page-marker-notes-host").shadowRoot;
    const popover = shadow.querySelector(".note-popover");
    shadow.querySelector(".edit-note").click();
    assert.equal(popover.classList.contains("visible"), true);
    assert.equal(popover.classList.contains("editing"), true);

    // 外部删除 ann1
    emitStorageChange({ [storageKey]: { oldValue: [ann1, ann2], newValue: [ann2] } });

    assert.equal(p.querySelector('.page-marker-highlight[data-marker-id="del-1"]'), null);
    assert.ok(p.querySelector('.page-marker-highlight[data-marker-id="keep-2"]'));
    assert.equal(p.textContent, "Alpha Beta");
    assert.equal(popover.classList.contains("visible"), false);
    assert.equal(popover.classList.contains("editing"), false);

    // 打开 ann2 的浮窗后，外部删除最后一条（chrome.storage.local.remove -> newValue: undefined）
    const mark2 = p.querySelector('.page-marker-highlight[data-marker-id="keep-2"]');
    mark2.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true, clientX: 15, clientY: 15 }));
    assert.equal(popover.classList.contains("visible"), true);

    emitStorageChange({ [storageKey]: { oldValue: [ann2], newValue: undefined } });

    assert.equal(p.querySelector(".page-marker-highlight"), null);
    assert.equal(p.textContent, "Alpha Beta");
    assert.equal(popover.classList.contains("visible"), false);
  } finally {
    dom.window.close();
  }
});

test("AnnotationStore.handleExternalChange never deadlocks syncInProgress on malformed data or listener errors", async () => {
  const { dom, stored } = createPage("<p>test</p>");
  const storageKey = "page-marker:unit-sync-test";
  const originalConsoleError = dom.window.console.error;
  dom.window.console.error = () => {};

  try {
    const store = new dom.window.PageMarkerAnnotationStore(storageKey);

    // 1. 非数组 newValue（字符串、对象、数字）
    store.handleExternalChange("corrupted-string");
    assert.equal(store.syncInProgress, false);
    store.handleExternalChange({ not: "an array" });
    assert.equal(store.syncInProgress, false);
    store.handleExternalChange(12345);
    assert.equal(store.syncInProgress, false);

    // 2. 含 null、缺 id、空 id、非字符串 id、id getter 抛错的数组条目
    const throwingIdItem = {};
    Object.defineProperty(throwingIdItem, "id", {
      enumerable: true,
      get() {
        throw new Error("bad id getter");
      }
    });
    const validItem = { id: "valid-1", text: "ok", prefix: "", suffix: "", color: "yellow", note: "" };

    store.handleExternalChange([null, undefined, {}, { id: "" }, { id: "   " }, { id: 42 }, throwingIdItem, validItem]);
    assert.equal(store.syncInProgress, false);
    assert.deepEqual(Array.from(store.getAll()), [validItem]);

    // 3. 订阅监听器抛错
    const unsubscribe = store.subscribe(() => {
      throw new Error("subscriber failure");
    });
    const validItem2 = { id: "valid-2", text: "ok2", prefix: "", suffix: "", color: "mint", note: "n" };
    store.handleExternalChange([validItem, validItem2]);
    assert.equal(store.syncInProgress, false);
    assert.equal(store.getAll().length, 2);
    unsubscribe();

    // 4. 内部意外抛错（模拟 notify 自身抛错），验证 try...finally 必然复位 syncInProgress
    const originalNotify = store.notify;
    store.notify = () => {
      throw new Error("forced internal failure");
    };
    assert.throws(() => store.handleExternalChange([validItem]), /forced internal failure/);
    assert.equal(store.syncInProgress, false);
    store.notify = originalNotify;

    // 5. 异常之后正常的 add / update / remove 仍能正常 persist() 落盘
    const added = { id: "after-error", text: "fresh", prefix: "", suffix: "", color: "coral", note: "" };
    await store.add(added);
    assert.ok(stored[storageKey].some((item) => item.id === "after-error"));

    await store.update("after-error", { note: "persisted" });
    assert.equal(stored[storageKey].find((item) => item.id === "after-error").note, "persisted");

    await store.remove("after-error");
    assert.equal(stored[storageKey].some((item) => item.id === "after-error"), false);
  } finally {
    dom.window.console.error = originalConsoleError;
    dom.window.close();
  }
});

test("AnnotationStore serializes concurrent writes and rolls back memory on storage failure", async () => {
  const { dom } = createPage("<p>queue test</p>");
  const storageKey = "page-marker:unit-queue-test";
  const originalConsoleError = dom.window.console.error;
  dom.window.console.error = () => {};

  try {
    let persistedValue = undefined;
    let inFlight = 0;
    let maxInFlight = 0;
    const writeSnapshots = [];
    const delays = [30, 10, 5, 1];
    let callIndex = 0;
    let failNextWrite = false;

    dom.window.chrome.storage.local = {
      async get(defaults) {
        return persistedValue === undefined ? { ...defaults } : { [storageKey]: persistedValue };
      },
      async set(values) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const delay = delays[callIndex++] ?? 0;
        await new Promise((resolve) => setTimeout(resolve, delay));
        inFlight -= 1;
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error("QUOTA_BYTES exceeded");
        }
        persistedValue = structuredClone(values[storageKey]);
        writeSnapshots.push(structuredClone(values[storageKey]));
      },
      async remove(key) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error("remove failed");
        }
        if (key === storageKey) {
          persistedValue = undefined;
          writeSnapshots.push([]);
        }
      }
    };

    const store = new dom.window.PageMarkerAnnotationStore(storageKey);
    const a1 = { id: "q-1", text: "one", prefix: "", suffix: "", color: "yellow", note: "" };
    const a2 = { id: "q-2", text: "two", prefix: "", suffix: "", color: "mint", note: "" };

    // 1. 连续并发调用 add / update / add / remove（故意让先发请求的延迟更长）
    await Promise.all([
      store.add(a1),
      store.update("q-1", { note: "updated-1" }),
      store.add(a2),
      store.remove("q-1")
    ]);

    assert.equal(maxInFlight, 1, "storage writes must be strictly serialized");
    assert.deepEqual(
      writeSnapshots.map((snap) => snap.map((item) => `${item.id}:${item.note}`)),
      [
        ["q-1:"],
        ["q-1:updated-1"],
        ["q-1:updated-1", "q-2:"],
        ["q-2:"]
      ]
    );
    assert.deepEqual(Array.from(store.getAll()), [a2]);
    assert.deepEqual(persistedValue, [a2]);

    // 2. add 写入失败：回滚内存、不触发 added 通知，且后续写入正常
    const events = [];
    store.subscribe((ev) => events.push(ev));

    const a3 = { id: "q-3", text: "three", prefix: "", suffix: "", color: "coral", note: "" };
    failNextWrite = true;
    await assert.rejects(() => store.add(a3), /QUOTA_BYTES exceeded/);
    assert.equal(store.get("q-3"), undefined);
    assert.deepEqual(Array.from(store.getAll()), [a2]);
    assert.equal(events.length, 0);

    // 3. update 写入失败：回滚内存到旧值、不触发 updated 通知
    failNextWrite = true;
    await assert.rejects(() => store.update("q-2", { color: "coral", note: "should rollback" }), /QUOTA_BYTES exceeded/);
    assert.deepEqual(store.get("q-2"), a2);
    assert.equal(events.length, 0);

    // 4. remove 写入失败：回滚内存保留条目、不触发 removed 通知
    failNextWrite = true;
    await assert.rejects(() => store.remove("q-2"), /remove failed/);
    assert.deepEqual(store.get("q-2"), a2);
    assert.equal(events.length, 0);

    // 5. 失败后队列未损坏，后续正常写入成功落盘
    await store.update("q-2", { note: "recovered" });
    assert.equal(store.get("q-2").note, "recovered");
    assert.equal(persistedValue[0].note, "recovered");
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "updated");
  } finally {
    dom.window.console.error = originalConsoleError;
    dom.window.close();
  }
});

test("content UI gracefully handles storage persistence failures without orphan highlights or unhandled rejections", async () => {
  const storageKey = "page-marker:https://example.test/article";
  const { dom, stored } = createPage("<p>rollback target and keep</p>");
  const originalConsoleError = dom.window.console.error;
  const errors = [];
  dom.window.console.error = (...args) => errors.push(args);

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  try {
    await new Promise((resolve) => setImmediate(resolve));

    const originalSet = dom.window.chrome.storage.local.set;
    const originalRemove = dom.window.chrome.storage.local.remove;

    // 1. 新增保存失败 -> 回滚 DOM 高亮，不留孤立高亮
    dom.window.chrome.storage.local.set = async () => {
      throw new Error("storage write denied");
    };

    const p = dom.window.document.querySelector("p");
    await markText(dom, p.firstChild, 0, 8);
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(p.querySelector(".page-marker-highlight"), null);
    assert.equal(p.textContent, "rollback target and keep");
    assert.equal(errors.some((args) => args[0] === "Failed to save annotation:"), true);

    // 2. 恢复 storage 后正常创建标注，再验证修改颜色/保存笔记/删除失败时的优雅降级
    dom.window.chrome.storage.local.set = originalSet;
    await markText(dom, p.firstChild, 0, 8);
    const mark = p.querySelector(".page-marker-highlight");
    assert.ok(mark);
    assert.equal(stored[storageKey].length, 1);

    mark.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true, clientX: 10, clientY: 10 }));
    const shadow = dom.window.document.querySelector("#page-marker-notes-host").shadowRoot;
    const popover = shadow.querySelector(".note-popover");

    dom.window.chrome.storage.local.set = async () => {
      throw new Error("update denied");
    };
    dom.window.chrome.storage.local.remove = async () => {
      throw new Error("remove denied");
    };

    // 修改颜色失败 -> 不更新高亮颜色且无未捕获 Rejection
    shadow.querySelector('.note-color[data-color="mint"]').click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(mark.style.backgroundColor, "rgb(255, 227, 110)");

    // 保存笔记失败 -> 保留编辑态且无未捕获 Rejection
    shadow.querySelector(".edit-note").click();
    shadow.querySelector(".popover-editor").value = "unsaved note";
    shadow.querySelector(".save-note").click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(popover.classList.contains("editing"), true);
    assert.equal(shadow.querySelector(".popover-note").textContent, "没有附加笔记。");

    // 删除标记失败 -> 保留 DOM 高亮且无未捕获 Rejection
    shadow.querySelector(".cancel-edit").click();
    shadow.querySelector(".delete-mark").click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(p.querySelector(".page-marker-highlight"));
    assert.equal(popover.classList.contains("visible"), true);

    assert.equal(unhandled.length, 0);
    dom.window.chrome.storage.local.remove = originalRemove;
  } finally {
    process.off("unhandledRejection", onUnhandled);
    dom.window.console.error = originalConsoleError;
    dom.window.close();
  }
});