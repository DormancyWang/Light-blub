(function (root) {
  "use strict";

  const MARKER_COLORS = Object.freeze({
    yellow: "#ffe36e",
    mint: "#9fe3c1",
    coral: "#ffb6a6"
  });

  const COLOR_LABELS = Object.freeze({
    yellow: "黄色",
    mint: "薄荷绿",
    coral: "珊瑚红"
  });

  function normalizeColor(color) {
    if (typeof color === "string" && Object.prototype.hasOwnProperty.call(MARKER_COLORS, color)) {
      return color;
    }
    return "yellow";
  }

  function normalizeExportedAt(exportedAt) {
    if (exportedAt instanceof Date && !Number.isNaN(exportedAt.getTime())) {
      return exportedAt.toISOString();
    }
    if (typeof exportedAt === "string" && exportedAt.trim()) {
      return exportedAt.trim();
    }
    return new Date().toISOString();
  }

  function filterPageGroups(pageGroups, options = {}) {
    if (!Array.isArray(pageGroups)) {
      return [];
    }
    const { query = "", color = "all" } = options || {};
    const activeColor = color && color !== "all" ? color : "all";
    const normalizedQuery = String(query || "").trim().toLocaleLowerCase();

    const filteredGroups = [];
    for (const group of pageGroups) {
      if (!group) continue;
      const sourceAnnotations = Array.isArray(group.annotations) ? group.annotations : [];
      const colorMatched = activeColor === "all"
        ? sourceAnnotations.slice()
        : sourceAnnotations.filter((annotation) => normalizeColor(annotation && annotation.color) === activeColor);

      if (!colorMatched.length) {
        continue;
      }

      let annotations = colorMatched;
      if (normalizedQuery) {
        const matchesUrl = String(group.url || "").toLocaleLowerCase().includes(normalizedQuery);
        if (!matchesUrl) {
          annotations = colorMatched.filter((annotation) => {
            const haystack = `${(annotation && annotation.text) || ""}\n${(annotation && annotation.note) || ""}`;
            return haystack.toLocaleLowerCase().includes(normalizedQuery);
          });
        }
      }

      if (annotations.length > 0) {
        filteredGroups.push({
          ...group,
          annotations
        });
      }
    }

    return filteredGroups;
  }

  function formatBlockquote(text) {
    const normalized = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    return normalized
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
  }

  function formatMarkdown(groups, options = {}) {
    const safeGroups = Array.isArray(groups) ? groups : [];
    const { exportedAt, query = "", color = "all" } = options || {};
    const timestamp = normalizeExportedAt(exportedAt);
    const trimmedQuery = String(query || "").trim();
    const activeColor = color && color !== "all" ? color : "all";
    const totalPages = safeGroups.length;
    const totalAnnotations = safeGroups.reduce(
      (sum, group) => sum + (Array.isArray(group && group.annotations) ? group.annotations.length : 0),
      0
    );

    const lines = [
      "# light-bulb 标记导出",
      "",
      `- 导出时间：${timestamp}`,
      `- 标记总数：${totalAnnotations}`,
      `- 页面总数：${totalPages}`
    ];

    if (trimmedQuery || activeColor !== "all") {
      const filterParts = [];
      if (trimmedQuery) {
        filterParts.push(`关键词「${trimmedQuery}」`);
      }
      if (activeColor !== "all") {
        const colorName = Object.prototype.hasOwnProperty.call(COLOR_LABELS, activeColor)
          ? COLOR_LABELS[activeColor]
          : activeColor;
        filterParts.push(`颜色「${colorName}」`);
      }
      lines.push(`- 筛选条件：${filterParts.join("，")}`);
    }

    if (safeGroups.length === 0 || totalAnnotations === 0) {
      lines.push("", "暂无可导出的标记。");
      return `${lines.join("\n")}\n`;
    }

    for (const group of safeGroups) {
      const annotations = Array.isArray(group && group.annotations) ? group.annotations : [];
      lines.push("", `## ${group.url || ""}`);

      for (const annotation of annotations) {
        const colorKey = normalizeColor(annotation && annotation.color);
        const colorLabel = COLOR_LABELS[colorKey];
        lines.push("", `### [${colorLabel}]`, "", formatBlockquote(annotation && annotation.text));

        const rawNote = annotation && annotation.note != null ? String(annotation.note) : "";
        if (rawNote.trim()) {
          const normalizedNote = rawNote.replace(/\r\n?/g, "\n");
          if (normalizedNote.includes("\n")) {
            lines.push("", "**笔记**：", normalizedNote);
          } else {
            lines.push("", `**笔记**：${normalizedNote}`);
          }
        }
      }
    }

    return `${lines.join("\n")}\n`;
  }

  function formatJson(groups, options = {}) {
    const safeGroups = Array.isArray(groups) ? groups : [];
    const { exportedAt, query = "", color = "all" } = options || {};
    const totalAnnotations = safeGroups.reduce(
      (sum, group) => sum + (Array.isArray(group && group.annotations) ? group.annotations.length : 0),
      0
    );

    const payload = {
      exportedAt: normalizeExportedAt(exportedAt),
      totalPages: safeGroups.length,
      totalAnnotations,
      filters: {
        query: String(query || "").trim(),
        color: color || "all"
      },
      pages: safeGroups.map((group) => ({
        url: group.url,
        annotations: (Array.isArray(group && group.annotations) ? group.annotations : []).map((annotation) => ({
          ...annotation
        }))
      }))
    };

    return JSON.stringify(payload, null, 2);
  }

  function buildExportFilename(format, date = new Date()) {
    const normalizedFormat = String(format || "").trim().toLowerCase();
    const ext = normalizedFormat === "json" ? "json" : "md";
    const parsedDate = date instanceof Date ? date : new Date(date);
    const validDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

    const pad = (value) => String(value).padStart(2, "0");
    const year = validDate.getUTCFullYear();
    const month = pad(validDate.getUTCMonth() + 1);
    const day = pad(validDate.getUTCDate());
    const hours = pad(validDate.getUTCHours());
    const minutes = pad(validDate.getUTCMinutes());
    const seconds = pad(validDate.getUTCSeconds());

    return `light-bulb-marks-${year}${month}${day}-${hours}${minutes}${seconds}.${ext}`;
  }

  const DashboardUtils = {
    MARKER_COLORS,
    COLOR_LABELS,
    normalizeColor,
    filterPageGroups,
    formatMarkdown,
    formatJson,
    buildExportFilename
  };

  if (root) {
    root.DashboardUtils = DashboardUtils;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = DashboardUtils;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
