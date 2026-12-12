(() => {
  /**
   * AnnotationStore - 统一的状态管理中心
   * 职责：管理所有标注数据、处理存储同步、通知观察者
   */
  class AnnotationStore {
    constructor(storageKey) {
      this.storageKey = storageKey;
      this.annotations = new Map(); // id -> annotation
      this.listeners = new Set();
      this.syncInProgress = false;
      this.writeQueue = Promise.resolve();
    }

    // 校验标注条目合法性
    isValidAnnotation(item) {
      if (!item || typeof item !== "object") return false;
      try {
        return typeof item.id === "string" && item.id.trim().length > 0;
      } catch {
        return false;
      }
    }

    // 比较两条标注是否发生变化（不依赖属性顺序，且容错异常 getter）
    hasAnnotationChanged(oldAnnotation, newAnnotation) {
      if (oldAnnotation === newAnnotation) return false;
      try {
        const oldKeys = Object.keys(oldAnnotation);
        const newKeys = Object.keys(newAnnotation);
        if (oldKeys.length !== newKeys.length) return true;
        for (const key of newKeys) {
          if (!Object.prototype.hasOwnProperty.call(oldAnnotation, key)) {
            return true;
          }
          const oldVal = oldAnnotation[key];
          const newVal = newAnnotation[key];
          if (oldVal !== newVal) {
            if (
              oldVal &&
              newVal &&
              typeof oldVal === "object" &&
              typeof newVal === "object"
            ) {
              if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
                return true;
              }
            } else {
              return true;
            }
          }
        }
        return false;
      } catch {
        return true;
      }
    }

    // 串行写队列：保证连续存储变更按顺序落盘，单次失败不破坏后续队列
    enqueueWrite(task) {
      const run = this.writeQueue.then(task, task);
      this.writeQueue = run.catch(() => {});
      return run;
    }

    // 观察者模式
    subscribe(listener) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }

    notify(event) {
      this.listeners.forEach((listener) => {
        try {
          listener(event);
        } catch (error) {
          console.error("Listener error:", error);
        }
      });
    }

    // 添加标注
    async add(annotation) {
      if (!this.isValidAnnotation(annotation)) {
        throw new Error("Invalid annotation");
      }
      return this.enqueueWrite(async () => {
        const hasPrev = this.annotations.has(annotation.id);
        const prev = this.annotations.get(annotation.id);
        this.annotations.set(annotation.id, annotation);
        try {
          await this.writeStorage();
        } catch (error) {
          if (this.annotations.get(annotation.id) === annotation) {
            if (hasPrev) {
              this.annotations.set(annotation.id, prev);
            } else {
              this.annotations.delete(annotation.id);
            }
          }
          throw error;
        }
        this.notify({ type: "added", annotation });
      });
    }

    // 更新标注
    async update(id, updates) {
      return this.enqueueWrite(async () => {
        const annotation = this.annotations.get(id);
        if (!annotation) return;
        const updated = { ...annotation, ...updates };
        this.annotations.set(id, updated);
        try {
          await this.writeStorage();
        } catch (error) {
          if (this.annotations.get(id) === updated) {
            this.annotations.set(id, annotation);
          }
          throw error;
        }
        this.notify({ type: "updated", annotation: updated, changes: updates });
      });
    }

    // 删除标注
    async remove(id) {
      return this.enqueueWrite(async () => {
        const annotation = this.annotations.get(id);
        if (!annotation) return;
        this.annotations.delete(id);
        try {
          await this.writeStorage();
        } catch (error) {
          if (!this.annotations.has(id)) {
            this.annotations.set(id, annotation);
          }
          throw error;
        }
        this.notify({ type: "removed", annotation });
      });
    }

    // 获取标注
    get(id) {
      return this.annotations.get(id);
    }

    // 获取所有标注
    getAll() {
      return Array.from(this.annotations.values());
    }

    // 执行单次存储写入（由串行写队列调度）
    async writeStorage() {
      if (this.syncInProgress) return;
      try {
        if (typeof chrome === "undefined" || !chrome.runtime?.id) return;
        const data = this.getAll();
        if (data.length > 0) {
          await chrome.storage.local.set({ [this.storageKey]: data });
        } else {
          await chrome.storage.local.remove(this.storageKey);
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes("Extension context invalidated")) {
          return;
        }
        console.error("Storage persist error:", error);
        throw error;
      }
    }

    // 持久化到存储（串行化）
    async persist() {
      if (this.syncInProgress) return;
      return this.enqueueWrite(() => this.writeStorage());
    }

    // 从存储加载
    async load() {
      try {
        if (typeof chrome === "undefined" || !chrome.runtime?.id) return;
        const result = await chrome.storage.local.get({ [this.storageKey]: [] });
        const raw = result[this.storageKey];
        const data = Array.isArray(raw)
          ? raw.filter((annotation) => this.isValidAnnotation(annotation))
          : [];
        this.annotations.clear();
        data.forEach((annotation) => this.annotations.set(annotation.id, annotation));
        this.notify({ type: "loaded", annotations: data });
      } catch (error) {
        if (error instanceof Error && error.message.includes("Extension context invalidated")) {
          return;
        }
        console.error("Storage load error:", error);
      }
    }

    // 处理外部存储变化
    handleExternalChange(newValue) {
      this.syncInProgress = true;
      try {
        if (newValue !== undefined && newValue !== null && !Array.isArray(newValue)) {
          console.error("Invalid external annotations data:", newValue);
          return;
        }

        const items = Array.isArray(newValue) ? newValue : [];
        const newAnnotations = new Map();
        for (const item of items) {
          if (!this.isValidAnnotation(item)) continue;
          newAnnotations.set(item.id, item);
        }

        const oldIds = new Set(this.annotations.keys());
        const newIds = new Set(newAnnotations.keys());

        // 找出删除的
        for (const id of oldIds) {
          if (!newIds.has(id)) {
            const annotation = this.annotations.get(id);
            this.annotations.delete(id);
            this.notify({ type: "removed", annotation, external: true });
          }
        }

        // 找出新增或更新的
        for (const [id, annotation] of newAnnotations) {
          const old = this.annotations.get(id);
          if (!old) {
            this.annotations.set(id, annotation);
            this.notify({ type: "added", annotation, external: true });
          } else if (this.hasAnnotationChanged(old, annotation)) {
            this.annotations.set(id, annotation);
            this.notify({ type: "updated", annotation, external: true });
          }
        }
      } finally {
        this.syncInProgress = false;
      }
    }
  }

  globalThis.PageMarkerAnnotationStore = AnnotationStore;
})();
