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
      onChanged: { addListener() {} }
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
  return { dom, stored };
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