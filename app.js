const storageKeys = {
  endpoint: "render-room.endpoint",
  apiKey: "render-room.api-key",
  model: "render-room.model",
  gallery: "render-room.gallery"
};

const galleryDbName = "render-room-gallery";
const galleryDbVersion = 1;
const galleryStoreName = "items";

const defaultModel = "gpt-image-2.5";

const state = {
  isGenerating: false,
  activeJobs: 0,
  pendingJobs: [],
  referenceFile: null,
  referencePreviewUrl: "",
  referenceFiles: [],
  referencePreviewUrls: [],
  gallery: loadGallery()
};

let galleryRevision = 0;
let galleryWriteQueue = Promise.resolve();

const elements = {
  form: document.querySelector('[data-role="composer-form"]'),
  prompt: document.querySelector("#prompt"),
  promptCount: document.querySelector('[data-role="prompt-count"]'),
  size: document.querySelector("#size"),
  quality: document.querySelector("#quality"),
  count: document.querySelector("#count"),
  negativePrompt: document.querySelector("#negative-prompt"),
  referenceInput: document.querySelector("#reference-image"),
  referencePreviewList: document.querySelector('[data-role="reference-preview-list"]'),
  promptBox: document.querySelector(".prompt-box"),
  generateButton: document.querySelector('[data-role="generate-button"]'),
  error: document.querySelector('[data-role="error"]'),
  previewEmpty: document.querySelector('[data-role="preview-empty"]'),
  previewLoading: document.querySelector('[data-role="preview-loading"]'),
  loadingDetail: document.querySelector('[data-role="loading-detail"]'),
  resultGrid: document.querySelector('[data-role="result-grid"]'),
  stageStatus: document.querySelector('[data-role="stage-status"]'),
  heroStatus: document.querySelector('[data-role="hero-status"]'),
  stageSize: document.querySelector('[data-role="stage-size"]'),
  messageList: document.querySelector('[data-role="result-grid"]'),
  endpointStatus: document.querySelector('[data-role="endpoint-status"]'),
  keyStatus: document.querySelector('[data-role="key-status"]'),
  modelName: document.querySelector('[data-role="model-name"]'),
  modelStatus: document.querySelector('[data-role="model-status"]'),
  dialog: document.querySelector('[data-role="settings-dialog"]'),
  settingsForm: document.querySelector('[data-role="settings-form"]'),
  lightboxDialog: document.querySelector('[data-role="lightbox-dialog"]'),
  lightboxImage: document.querySelector('[data-role="lightbox-image"]'),
  contextMenu: document.querySelector('[data-role="image-context-menu"]'),
  endpoint: document.querySelector("#endpoint"),
  apiKey: document.querySelector("#api-key"),
  model: document.querySelector("#model"),
  modelResults: document.querySelector('[data-role="model-results"]'),
  discoverModels: document.querySelector('[data-action="discover-models"]')
};

let contextImageSource = "";

function loadGallery() {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKeys.gallery) || "[]");
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

function openGalleryDb() {
  if (!window.indexedDB) return Promise.reject(new Error("IndexedDB unavailable"));
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(galleryDbName, galleryDbVersion);
    request.addEventListener("upgradeneeded", () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(galleryStoreName)) {
        database.createObjectStore(galleryStoreName, { keyPath: "id" });
      }
    });
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error || new Error("IndexedDB open failed")));
  });
}

async function readGalleryDb() {
  const database = await openGalleryDb();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(galleryStoreName, "readonly");
    const request = transaction.objectStore(galleryStoreName).getAll();
    request.addEventListener("success", () => {
      database.close();
      resolve(request.result.sort((left, right) => left.id - right.id).map(({ id, ...item }) => item));
    });
    request.addEventListener("error", () => {
      database.close();
      reject(request.error || new Error("IndexedDB read failed"));
    });
  });
}

async function writeGalleryDb(items) {
  const database = await openGalleryDb();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(galleryStoreName, "readwrite");
    const store = transaction.objectStore(galleryStoreName);
    store.clear();
    items.forEach((item, index) => store.put({ ...item, id: index }));
    transaction.addEventListener("complete", () => {
      database.close();
      resolve();
    });
    transaction.addEventListener("error", () => {
      database.close();
      reject(transaction.error || new Error("IndexedDB write failed"));
    });
  });
}

async function clearGalleryDb() {
  try {
    const database = await openGalleryDb();
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(galleryStoreName, "readwrite");
      transaction.objectStore(galleryStoreName).clear();
      transaction.addEventListener("complete", resolve);
      transaction.addEventListener("error", () => reject(transaction.error));
    });
    database.close();
  } catch {
    // localStorage fallback is still cleared by the caller.
  }
}

function localServiceUrl(path) {
  if (window.location.protocol === "file:") return `http://127.0.0.1:8787${path}`;
  if (window.location.protocol === "http:" && (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1")) return path;
  return "";
}

async function readRemoteGallery() {
  const url = localServiceUrl("/api/gallery");
  if (!url) return [];
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`读取记录失败（${response.status}）`);
  const payload = await response.json();
  return Array.isArray(payload.items) ? payload.items : [];
}

async function writeRemoteGallery(items) {
  const url = localServiceUrl("/api/gallery");
  if (!url) return;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items })
  });
  if (!response.ok) throw new Error(`保存记录失败（${response.status}）`);
}

async function hydrateGallery() {
  const revisionAtStart = galleryRevision;
  try {
    const [stored, remote] = await Promise.all([
      readGalleryDb().catch(() => []),
      readRemoteGallery().catch(() => [])
    ]);
    const persisted = mergeGalleryItems(remote, stored);
    if (galleryRevision === revisionAtStart) {
      if (persisted.length) {
        const merged = mergeGalleryItems(persisted, state.gallery);
        state.gallery = merged;
        if (!sameGalleryItems(merged, persisted)) await saveGallery();
      } else if (state.gallery.length) {
        await saveGallery();
      }
    } else {
      state.gallery = mergeGalleryItems(state.gallery, persisted);
      await saveGallery();
    }
    renderGallery();
  } catch {
    // Keep the synchronous localStorage snapshot when IndexedDB is unavailable.
  }
}

function normalizeEndpoint(endpoint) {
  const value = endpoint.trim().replace(/\/+$/, "");
  if (!value) return "";

  let url;
  try {
    url = new URL(value);
  } catch {
    return value;
  }

  const pathname = url.pathname.replace(/\/+$/, "");
  if (/\/models$/i.test(pathname)) {
    url.pathname = pathname.replace(/\/models$/i, "/images/generations");
    return url.href;
  }
  if (/\/(?:images\/(?:generations|edits)|chat\/completions|responses)$/i.test(pathname)) {
    url.pathname = pathname;
    return url.href;
  }

  url.pathname = /\/v1$/i.test(pathname)
    ? `${pathname}/images/generations`
    : `${pathname}/v1/images/generations`;
  return url.href;
}

function normalizeModel(model) {
  const value = model.trim();
  return value || defaultModel;
}

async function saveGallery() {
  const items = mergeGalleryItems(state.gallery);
  galleryWriteQueue = galleryWriteQueue.catch(() => {}).then(async () => {
    let remoteSaved = false;
    try {
      await writeRemoteGallery(items);
      remoteSaved = true;
    } catch {
      // Continue with browser storage when the local service is unavailable.
    }
    try {
      await writeGalleryDb(items);
      localStorage.removeItem(storageKeys.gallery);
    } catch {
      try {
        localStorage.setItem(storageKeys.gallery, JSON.stringify(items));
      } catch {
        // Preserve as many recent records as the browser can store.
        for (let length = Math.min(items.length, 12); length > 0; length -= 1) {
          try {
            localStorage.setItem(storageKeys.gallery, JSON.stringify(items.slice(0, length)));
            return;
          } catch {
            // Try a smaller recent set.
          }
        }
      }
    }
    if (!remoteSaved && !items.length) localStorage.removeItem(storageKeys.gallery);
  });
  return galleryWriteQueue;
}

function normalizeGalleryItem(item) {
  if (!item || typeof item !== "object") return null;
  const images = Array.isArray(item.images)
    ? item.images.filter((source) => typeof source === "string" && source.trim())
    : typeof item.src === "string" && item.src.trim()
      ? [item.src]
      : [];
  if (!images.length) return null;
  return {
    ...item,
    images,
    referenceImages: Array.isArray(item.referenceImages)
      ? item.referenceImages.filter((reference) => reference && typeof reference.data === "string" && reference.data.trim())
      : [],
    src: item.src || images[0]
  };
}

function galleryItemKey(item) {
  const normalized = normalizeGalleryItem(item);
  if (!normalized) return "";
  if (normalized.batchId) return `batch:${normalized.batchId}`;
  return [
    normalized.src,
    normalized.prompt || "",
    normalized.model || "",
    normalized.size || "",
    normalized.quality || ""
  ].join("\u0001");
}

function mergeGalleryItems(...collections) {
  const merged = [];
  const seen = new Set();
  collections.flat().forEach((item) => {
    const normalized = normalizeGalleryItem(item);
    const key = galleryItemKey(normalized);
    if (!normalized || !key || seen.has(key)) return;
    seen.add(key);
    merged.push(normalized);
  });
  return merged.slice(0, 12);
}

function sameGalleryItems(left, right) {
  const leftKeys = mergeGalleryItems(left).map(galleryItemKey);
  const rightKeys = mergeGalleryItems(right).map(galleryItemKey);
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index]);
}

function getSettings() {
  const storedEndpoint = localStorage.getItem(storageKeys.endpoint) || "";
  const endpoint = normalizeEndpoint(storedEndpoint);
  const storedModel = localStorage.getItem(storageKeys.model) || "";
  const model = normalizeModel(storedModel);
  if (storedEndpoint && endpoint !== storedEndpoint) {
    localStorage.setItem(storageKeys.endpoint, endpoint);
  }
  if (storedModel !== model) {
    localStorage.setItem(storageKeys.model, model);
  }
  return {
    endpoint,
    apiKey: localStorage.getItem(storageKeys.apiKey) || "",
    model
  };
}

function updateConnectionStatus() {
  const { endpoint, apiKey, model } = getSettings();
  elements.endpointStatus.textContent = endpoint ? shortenEndpoint(endpoint) : "未配置";
  elements.keyStatus.textContent = apiKey ? "已保存" : "未保存";
  elements.heroStatus.innerHTML = `<span class="status-dot"></span>${endpoint && apiKey ? "中转站已连接" : "尚未连接"}`;
  elements.modelName.textContent = model;
  if (elements.modelStatus) elements.modelStatus.textContent = model;
}

function shortenEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return `${url.host}${url.pathname.length > 18 ? "…" : url.pathname}`;
  } catch {
    return "地址待检查";
  }
}

function updatePromptCount() {
  elements.promptCount.textContent = `${elements.prompt.value.length} / 2000`;
}

function setError(message = "") {
  elements.error.textContent = message;
  elements.error.hidden = !message;
}

function setGenerating(isGenerating) {
  state.activeJobs = Math.max(0, state.activeJobs + (isGenerating ? 1 : -1));
  state.isGenerating = state.activeJobs > 0;
  elements.generateButton.disabled = false;
  elements.generateButton.innerHTML = state.isGenerating
    ? '<span class="loader loader--button" aria-hidden="true"></span>继续生成'
    : '<svg aria-hidden="true" viewBox="0 0 20 20" fill="none"><path d="M10 2.5v15M2.5 10h15M4.6 4.6l10.8 10.8M15.4 4.6 4.6 15.4" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>生成图像';
  elements.previewLoading.hidden = true;
  elements.previewEmpty.hidden = state.pendingJobs.length > 0 || state.gallery.length > 0;
  if (state.isGenerating) elements.stageStatus.textContent = `生成中 · ${state.activeJobs} 个任务`;
  document.querySelectorAll(".status-dot").forEach((dot) => dot.classList.toggle("is-live", state.isGenerating));
}

function setPreviewImages(images) {
  elements.previewEmpty.hidden = images.length > 0 || state.gallery.length > 0;
}

function renderGallery() {
  const list = elements.messageList;
  list.querySelectorAll(".result-entry, .generation-entry").forEach((entry) => entry.remove());
  const items = state.gallery.map(normalizeGalleryItem).filter(Boolean);
  elements.previewEmpty.hidden = items.length > 0 || state.pendingJobs.length > 0;

  const loadingEntries = state.pendingJobs.map((job, index) => {
    const entry = document.createElement("article");
    entry.className = "result-entry generation-entry result-entry--loading";
    entry.style.animationDelay = `${Math.min(index, 8) * 24}ms`;

    const avatar = document.createElement("div");
    avatar.className = "result-avatar";
    avatar.textContent = "AI";

    const body = document.createElement("div");
    body.className = "result-entry-body";

    const head = document.createElement("div");
    head.className = "result-entry-head";
    const title = document.createElement("strong");
    title.className = "result-entry-title";
    title.textContent = "正在生成";
    const meta = document.createElement("small");
    meta.className = "result-entry-meta";
    meta.textContent = `${job.model || defaultModel} · ${job.size || "1024x1024"} · ${job.quality || "high"}`;
    head.append(title, meta);

    const prompt = document.createElement("p");
    prompt.className = "result-prompt";
    prompt.textContent = job.prompt || "未命名提示词";

    const images = document.createElement("div");
    images.className = "result-images";
    const imageWrap = document.createElement("div");
    imageWrap.className = "result-image-wrap result-image-wrap--loading";
    const loader = document.createElement("span");
    loader.className = "loader";
    const loadingText = document.createElement("span");
    loadingText.className = "result-loading-text";
    loadingText.textContent = "生成中…";
    imageWrap.append(loader, loadingText);
    images.append(imageWrap);

    body.append(head, prompt, images);
    entry.append(avatar, body);
    return entry;
  });
  list.append(...loadingEntries);

  if (!items.length) return;

  const entries = items.flatMap((item) => item.images.map((source, imageIndex) => ({ item, source, imageIndex })));
  list.append(...entries.map(({ item, source, imageIndex }, index) => {
    const entry = document.createElement("article");
    entry.className = "result-entry";
    entry.style.animationDelay = `${Math.min(index, 8) * 24}ms`;

    const avatar = document.createElement("div");
    avatar.className = "result-avatar";
    avatar.textContent = "AI";

    const body = document.createElement("div");
    body.className = "result-entry-body";

    const head = document.createElement("div");
    head.className = "result-entry-head";
    const title = document.createElement("strong");
    title.className = "result-entry-title";
    title.textContent = "生成结果";
    const actions = document.createElement("div");
    actions.className = "result-entry-actions";
    const meta = document.createElement("small");
    meta.className = "result-entry-meta";
    meta.textContent = `${item.model || defaultModel} · ${item.size || "1024x1024"} · ${item.quality || "high"}`;
    const reuse = document.createElement("button");
    reuse.type = "button";
    reuse.className = "result-reuse-button";
    reuse.textContent = "复用";
    reuse.setAttribute("aria-label", "复用这次生成的文案和参考图");
    reuse.addEventListener("click", () => reuseGalleryItem(item));
    actions.append(meta, reuse);
    head.append(title, actions);

    const prompt = document.createElement("p");
    prompt.className = "result-prompt";
    prompt.textContent = item.prompt || "未命名提示词";

    const images = document.createElement("div");
    images.className = "result-images";
    images.dataset.count = "1";
    const imageWrap = document.createElement("button");
    imageWrap.type = "button";
    imageWrap.className = "result-image-wrap";
    imageWrap.setAttribute("aria-label", `点击放大查看第 ${imageIndex + 1} 张生成图片`);
    imageWrap.addEventListener("click", () => openLightbox(source, item.prompt));
    imageWrap.addEventListener("contextmenu", (event) => showImageContextMenu(event, source));

    const image = document.createElement("img");
    image.className = "result-image";
    image.src = source;
    image.alt = item.prompt || "生成结果";
    image.loading = "lazy";
    const hint = document.createElement("span");
    hint.className = "result-image-hint";
    hint.textContent = "点击放大 · 右键复制";
    imageWrap.append(image, hint);
    images.append(imageWrap);
    body.append(head, prompt, images);
    entry.append(avatar, body);
    return entry;
  }));
}

function showToast(message) {
  const toast = document.querySelector('[data-role="toast"]');
  toast.textContent = message;
  toast.hidden = false;
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => { toast.hidden = true; }, 2200);
}

function openLightbox(source, alt = "生成结果大图") {
  elements.lightboxImage.src = source;
  elements.lightboxImage.alt = alt || "生成结果大图";
  elements.lightboxDialog.showModal();
}

function showImageContextMenu(event, source) {
  event.preventDefault();
  contextImageSource = source;
  const menu = elements.contextMenu;
  menu.hidden = false;
  const padding = 8;
  const left = Math.min(event.clientX, window.innerWidth - menu.offsetWidth - padding);
  const top = Math.min(event.clientY, window.innerHeight - menu.offsetHeight - padding);
  menu.style.left = `${Math.max(padding, left)}px`;
  menu.style.top = `${Math.max(padding, top)}px`;
}

async function copyImage() {
  if (!contextImageSource) return;
  try {
    const response = await fetch(contextImageSource);
    const blob = await response.blob();
    if (navigator.clipboard?.write && window.ClipboardItem) {
      const type = blob.type || "image/png";
      await navigator.clipboard.write([new ClipboardItem({ [type]: blob })]);
      showToast("图片已复制");
    } else {
      await navigator.clipboard.writeText(contextImageSource);
      showToast("图片地址已复制");
    }
  } catch {
    try {
      await navigator.clipboard.writeText(contextImageSource);
      showToast("图片地址已复制");
    } catch {
      showToast("复制失败，请检查浏览器权限");
    }
  }
  elements.contextMenu.hidden = true;
}

async function copyImageUrl() {
  if (!contextImageSource) return;
  try {
    await navigator.clipboard.writeText(contextImageSource);
    showToast("图片地址已复制");
  } catch {
    showToast("复制失败，请检查浏览器权限");
  }
  elements.contextMenu.hidden = true;
}

function readResponseImages(payload) {
  const images = [];
  const seen = new Set();

  function addImage(value) {
    if (typeof value !== "string" || !value.trim()) return;
    const text = value.trim();
    let image;
    if (text.startsWith("data:image/")) {
      const separator = text.indexOf(",");
      image = separator === -1
        ? text
        : `${text.slice(0, separator)},${text.slice(separator + 1).replace(/\s+/g, "")}`;
    } else if (text.startsWith("http") || text.startsWith("/") || text.startsWith("./") || text.startsWith("../")) {
      image = text;
    } else {
      image = `data:image/png;base64,${text.replace(/\s+/g, "")}`;
    }
    if (!seen.has(image)) {
      seen.add(image);
      images.push(image);
    }
  }

  function readString(value, key) {
    if (typeof value !== "string" || !value.trim()) return;
    const text = value.trim();
    if (text.startsWith("{") || text.startsWith("[")) {
      try {
        visit(JSON.parse(text), key, 0);
      } catch {
        // Keep parsing the original text for markdown and URLs.
      }
    }
    if (text.startsWith("data:image/")) {
      addImage(text);
      return;
    }
    if ((key === "url" || key === "image_url") && (text.startsWith("http") || text.startsWith("/") || text.startsWith("./") || text.startsWith("../"))) {
      addImage(text);
      return;
    }
    const markdownUrls = [...text.matchAll(/!?\[[^\]]*\]\((https?:\/\/[^)]+)\)/g)].map((match) => match[1]);
    markdownUrls.forEach((url) => addImage(url));
    const urls = [...text.matchAll(/https?:\/\/[^\s<>\"')]+/g)].map((match) => match[0]);
    if (["url", "image", "image_url", "data", "images", "output", "result", "response", "content", "message", "text"].includes(key)) {
      urls.forEach((url) => addImage(url));
    }
  }

  function visit(value, key = "", depth = 0) {
    if (!value || depth > 8) return;
    if (typeof value === "string") {
      if (["b64_json", "image_base64", "base64"].includes(key)) addImage(value);
      readString(value, key);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, key, depth + 1));
      return;
    }
    if (typeof value !== "object") return;

    if (typeof value.b64_json === "string") addImage(value.b64_json);
    if (typeof value.image_base64 === "string") addImage(value.image_base64);
    if (typeof value.base64 === "string") addImage(value.base64);
    if (typeof value.url === "string") readString(value.url, "url");
    if (typeof value.image_url === "string") readString(value.image_url, "image_url");
    if (value.image_url && typeof value.image_url === "object") visit(value.image_url, "image_url", depth + 1);

    Object.entries(value).forEach(([childKey, childValue]) => {
      if (["data", "images", "output", "choices", "content", "message", "result", "response", "text", "url", "image", "image_url"].includes(childKey)) {
        visit(childValue, childKey, depth + 1);
      }
    });
  }

  visit(payload);
  return images;
}

function describeResponse(payload) {
  if (!payload || typeof payload !== "object") return typeof payload;
  const keys = Object.keys(payload);
  const summary = keys.length ? keys.slice(0, 10).join(", ") : "空对象";
  const message = typeof payload.message === "string" ? payload.message.trim().slice(0, 180) : "";
  return message ? `${summary}，message：${message}` : summary;
}

function renderReferencePreviews() {
  if (!elements.referencePreviewList) return;
  elements.referencePreviewList.replaceChildren();
  state.referenceFiles.forEach((file, index) => {
    const preview = document.createElement("div");
    preview.className = "reference-preview";
    preview.title = file.name || `参考图 ${index + 1}`;

    const image = document.createElement("img");
    image.src = state.referencePreviewUrls[index];
    image.alt = file.name || `参考图 ${index + 1}`;
    image.addEventListener("click", () => openLightbox(image.src, image.alt));

    const name = document.createElement("span");
    name.textContent = file.name || `参考图 ${index + 1}`;

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "remove-reference";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `移除${file.name || `第 ${index + 1} 张参考图`}`);
    remove.addEventListener("click", () => removeReferenceFile(index));

    preview.append(image, name, remove);
    elements.referencePreviewList.append(preview);
  });
  elements.referencePreviewList.hidden = state.referenceFiles.length === 0;
}

function addReferenceFiles(files) {
  const candidates = Array.from(files || []);
  if (!candidates.length) return false;
  const validFiles = candidates.filter((file) => file.type.startsWith("image/") && file.size <= 10 * 1024 * 1024);
  if (validFiles.length !== candidates.length) setError("参考图必须是图片文件，且每张不能超过 10 MB。");
  const remaining = Math.max(0, 8 - state.referenceFiles.length);
  if (validFiles.length > remaining) setError("最多同时添加 8 张参考图。");
  const filesToAdd = validFiles.slice(0, remaining);
  filesToAdd.forEach((file) => {
    state.referenceFiles.push(file);
    state.referencePreviewUrls.push(URL.createObjectURL(file));
  });
  state.referenceFile = state.referenceFiles[0] || null;
  state.referencePreviewUrl = state.referencePreviewUrls[0] || "";
  renderReferencePreviews();
  if (filesToAdd.length) setError("");
  return filesToAdd.length > 0;
}

function removeReferenceFile(index) {
  const previewUrl = state.referencePreviewUrls[index];
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  state.referenceFiles.splice(index, 1);
  state.referencePreviewUrls.splice(index, 1);
  state.referenceFile = state.referenceFiles[0] || null;
  state.referencePreviewUrl = state.referencePreviewUrls[0] || "";
  renderReferencePreviews();
}

function clearReferenceFile() {
  state.referencePreviewUrls.forEach((url) => URL.revokeObjectURL(url));
  state.referenceFiles = [];
  state.referencePreviewUrls = [];
  state.referenceFile = null;
  state.referencePreviewUrl = "";
  elements.referenceInput.value = "";
  renderReferencePreviews();
}

async function dataUrlToFile(reference, index) {
  const response = await fetch(reference.data);
  const blob = await response.blob();
  const type = reference.type || blob.type || "image/png";
  const name = reference.name || `reference-${index + 1}.png`;
  return new File([blob], name, { type });
}

async function reuseGalleryItem(item) {
  elements.prompt.value = item.prompt || "";
  elements.prompt.dispatchEvent(new Event("input", { bubbles: true }));
  elements.prompt.focus();

  if (item.size && [...elements.size.options].some((option) => option.value === item.size)) {
    elements.size.value = item.size;
    elements.size.dispatchEvent(new Event("change", { bubbles: true }));
  }
  if (item.quality && [...elements.quality.options].some((option) => option.value === item.quality)) {
    elements.quality.value = item.quality;
  }
  if (item.images?.length) {
    const count = String(Math.min(item.images.length, 4));
    if ([...elements.count.options].some((option) => option.value === count)) elements.count.value = count;
  }
  elements.negativePrompt.value = item.negativePrompt || "";

  clearReferenceFile();
  const references = Array.isArray(item.referenceImages) ? item.referenceImages : [];
  if (references.length) {
    try {
      const files = await Promise.all(references.map((reference, index) => dataUrlToFile(reference, index)));
      addReferenceFiles(files);
    } catch {
      setError("参考图恢复失败，请重新上传参考图。提示词已经恢复。");
    }
  }
  showToast(references.length ? "已复用文案和参考图" : "已复用文案");
}

function usesLocalProxy() {
  return window.location.protocol === "file:" ||
    (window.location.protocol === "http:" &&
      (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1"));
}

function proxyUrl() {
  return window.location.protocol === "file:" ? "http://127.0.0.1:8787/api/generate" : "/api/generate";
}

function imageProxyUrl() {
  return window.location.protocol === "file:" ? "http://127.0.0.1:8787/api/image" : "/api/image";
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(reader.result));
    reader.addEventListener("error", () => reject(new Error("图片读取失败。")));
    reader.readAsDataURL(blob);
  });
}

function detectImageMime(buffer, declaredType = "", source = "") {
  const contentType = declaredType.split(";", 1)[0].trim().toLowerCase();
  if (contentType.startsWith("image/")) return contentType;

  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && String.fromCharCode(...bytes.slice(0, 6)) === "GIF89a") return "image/gif";
  if (bytes.length >= 6 && String.fromCharCode(...bytes.slice(0, 6)) === "GIF87a") return "image/gif";
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";

  try {
    const pathname = new URL(source).pathname.toLowerCase();
    const extension = pathname.match(/\.(png|jpe?g|gif|webp|avif)(?:$|[?#])/i)?.[1];
    if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
    if (extension) return `image/${extension}`;
  } catch {
    // The source may be a data URL or a relative path.
  }

  return "";
}

async function imageBlobToDataUrl(blob, source = "") {
  const buffer = await blob.arrayBuffer();
  const mime = detectImageMime(buffer, blob.type, source);
  if (!mime) return "";
  return blobToDataUrl(new Blob([buffer], { type: mime }));
}

async function prepareImageSources(images, apiKey, endpoint) {
  if (!usesLocalProxy()) return images;

  return Promise.all(images.map(async (source) => {
    if (!source.startsWith("http")) {
      if (!(source.startsWith("/") || source.startsWith("./") || source.startsWith("../"))) return source;
      try {
        source = new URL(source, endpoint).href;
      } catch {
        throw new Error("中转站返回了无法解析的相对图片地址。");
      }
    }

    const response = await fetch(imageProxyUrl(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        url: source,
        apiKey
      })
    });

    if (!response.ok) {
      let detail = "";
      try {
        const payload = await response.json();
        detail = payload?.error?.message || "";
      } catch {
        detail = "";
      }
      throw new Error(detail || `图片地址无法读取（${response.status}）。中转站返回的图片 URL 可能已过期。`);
    }

    const blob = await response.blob();
    const image = await imageBlobToDataUrl(blob, source);
    if (!image) {
      const upstreamUrl = response.headers.get("x-image-upstream-url") || source;
      const contentType = blob.type || "未提供";
      let detail = "";
      if (contentType.includes("html")) {
        const html = await blob.text();
        const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim();
        detail = title ? ` 页面标题：${title.slice(0, 120)}` : " 返回内容是 HTML 页面。";
      }
      throw new Error(`中转站返回的 URL 不是图片文件（Content-Type：${contentType}）。上游地址：${upstreamUrl}${detail}`);
    }
    return image;
  }));
}

function resolveEditEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    if (/\/images\/generations\/?$/i.test(url.pathname)) {
      url.pathname = url.pathname.replace(/generations\/?$/i, "edits");
    }
    return url.href;
  } catch {
    return endpoint.replace(/\/generations\/?$/, "/edits");
  }
}

function resolveModelsEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    const pathname = url.pathname.replace(/\/+$/, "");
    if (/\/models$/i.test(pathname)) {
      url.pathname = pathname;
    } else if (/\/images\/(?:generations|edits)$/i.test(pathname)) {
      url.pathname = url.pathname.replace(/\/images\/(?:generations|edits)\/?$/i, "/models");
    } else if (/\/v1$/i.test(pathname)) {
      url.pathname = `${pathname}/models`;
    } else {
      url.pathname = `${pathname}/v1/models`;
    }
    return url.href;
  } catch {
    return endpoint.replace(/\/images\/(?:generations|edits)\/?$/, "/models");
  }
}

async function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(reader.result));
    reader.addEventListener("error", () => reject(new Error("参考图读取失败。")));
    reader.readAsDataURL(file);
  });
}

async function requestImages(endpoint, apiKey, requestBody, referenceFiles = []) {
  const proxy = usesLocalProxy();
  const files = Array.isArray(referenceFiles) ? referenceFiles.filter(Boolean) : referenceFiles ? [referenceFiles] : [];
  const targetEndpoint = files.length ? resolveEditEndpoint(endpoint) : endpoint;
  const url = proxy ? proxyUrl() : targetEndpoint;
  const headers = {};
  let body;

  if (files.length && !proxy) {
    body = new FormData();
    Object.entries(requestBody).forEach(([key, value]) => body.append(key, String(value)));
    files.forEach((file) => body.append("image", file, file.name));
    headers.Authorization = `Bearer ${apiKey}`;
  } else if (proxy) {
    body = {
      endpoint: targetEndpoint,
      apiKey,
      request: requestBody,
      referenceImages: await Promise.all(files.map(async (file) => ({
        name: file.name,
        type: file.type,
        data: await fileToDataUrl(file)
      })))
    };
    headers["Content-Type"] = "application/json";
  } else {
    body = JSON.stringify(requestBody);
    headers["Content-Type"] = "application/json";
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    return await fetch(url, {
      method: "POST",
      headers,
      body: proxy || files.length ? (proxy ? JSON.stringify(body) : body) : body
    });
  } catch (error) {
    if (error instanceof TypeError && error.message.toLowerCase().includes("fetch")) {
      const hint = window.location.protocol === "file:"
        ? "请在项目目录运行 node server.mjs，然后刷新页面。"
        : "请检查中转站地址、网络连接和跨域配置。";
      throw new Error(`本地代理未连接。${hint}`);
    }
    throw error;
  }
}

async function requestAvailableModels(endpoint, apiKey) {
  const proxy = usesLocalProxy();
  const url = proxy ? (window.location.protocol === "file:" ? "http://127.0.0.1:8787/api/models" : "/api/models") : resolveModelsEndpoint(endpoint);
  const response = proxy
    ? await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint, apiKey })
      })
    : await fetch(url, {
        headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` }
      });
  const text = await response.text();
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { message: text };
  }
  if (!response.ok) {
    throw new Error(payload?.error?.message || payload?.message || `读取模型列表失败（${response.status}）`);
  }
  return payload;
}

function readModelIds(payload) {
  const ids = [];
  const seen = new Set();
  function visit(value, depth = 0) {
    if (!value || depth > 6) return;
    if (Array.isArray(value)) {
      value.forEach((item) => {
        if (typeof item === "string" && item.trim()) {
          const id = item.trim();
          if (!seen.has(id)) {
            seen.add(id);
            ids.push(id);
          }
          return;
        }
        visit(item, depth + 1);
      });
      return;
    }
    if (typeof value !== "object") return;
    const candidate = [value.id, value.model, value.name].find((item) => typeof item === "string" && item.trim());
    if (candidate && !seen.has(candidate.trim())) {
      seen.add(candidate.trim());
      ids.push(candidate.trim());
    }
    Object.values(value).forEach((child) => visit(child, depth + 1));
  }
  visit(payload);
  return ids;
}

function isImageModelId(modelId) {
  return /(image|dall[-_ ]?e|imagen|flux|ideogram|stable[-_ ]?diffusion|sdxl|seedream|kolors|recraft|qwen[-_ ]?image|hunyuan.*image|playground)/i.test(modelId);
}

function getImageModelCandidates(modelIds, includeUnknown = true) {
  const knownImageModels = modelIds.filter(isImageModelId);
  if (knownImageModels.length || !includeUnknown) return knownImageModels;

  const nonImageModels = /(embedding|moderation|whisper|transcri(?:be|ption)|speech|tts|rerank|guard|text[-_ ]?generation|chat[-_ ]?completion)/i;
  return modelIds.filter((modelId) => !nonImageModels.test(modelId));
}

function renderModelChoices(modelIds) {
  if (!elements.modelResults) return;
  const datalist = document.querySelector("#image-model-options");
  const candidates = getImageModelCandidates(modelIds, true);
  const uniqueCandidates = [...new Set(candidates)];

  if (datalist) {
    datalist.replaceChildren(...uniqueCandidates.map((modelId) => {
      const option = document.createElement("option");
      option.value = modelId;
      return option;
    }));
  }

  elements.modelResults.replaceChildren();
  elements.modelResults.hidden = false;
  if (!uniqueCandidates.length) {
    const empty = document.createElement("span");
    empty.className = "model-empty";
    empty.textContent = "中转站没有返回可识别的模型。你仍可以手动输入模型名称。";
    elements.modelResults.append(empty);
    return [];
  }

  uniqueCandidates.slice(0, 40).forEach((modelId) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = modelId;
    button.addEventListener("click", () => {
      elements.model.value = modelId;
      elements.modelResults.querySelectorAll("button").forEach((item) => item.classList.toggle("is-selected", item === button));
    });
    elements.modelResults.append(button);
  });
  return uniqueCandidates;
}

async function discoverModels() {
  const endpoint = normalizeEndpoint(elements.endpoint.value);
  const apiKey = elements.apiKey.value.trim();
  if (!endpoint || !apiKey) {
    if (elements.modelResults) {
      elements.modelResults.hidden = false;
      elements.modelResults.textContent = "请先填写中转站 endpoint 和 API key。";
    }
    return;
  }

  const button = elements.discoverModels;
  const originalLabel = button?.textContent || "检索可用模型";
  if (button) {
    button.disabled = true;
    button.textContent = "检索中…";
  }
  if (elements.modelResults) {
    elements.modelResults.hidden = false;
    elements.modelResults.textContent = "正在读取中转站模型列表…";
  }

  try {
    const payload = await requestAvailableModels(endpoint, apiKey);
    const modelIds = readModelIds(payload);
    const candidates = renderModelChoices(modelIds);
    if (!modelIds.length) throw new Error("中转站返回的模型列表为空。");
    showToast(`已读取 ${candidates.length || modelIds.length} 个可选模型`);
  } catch (error) {
    if (elements.modelResults) {
      elements.modelResults.hidden = false;
      elements.modelResults.textContent = error.message || "读取模型列表失败。";
    }
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = originalLabel;
    }
  }
}

function chooseImageModel(modelIds, currentModel) {
  const imageModels = modelIds.filter(isImageModelId);
  if (!imageModels.length) return "";
  const currentFamily = currentModel.toLowerCase().replace(/[-_. ]/g, "");
  return imageModels.slice().sort((left, right) => {
    const score = (model) => {
      const normalized = model.toLowerCase().replace(/[-_. ]/g, "");
      if (normalized === currentFamily) return 100;
      if (normalized.startsWith(currentFamily)) return 90;
      if (normalized.includes("gptimage")) return 80;
      if (normalized.includes("dalle")) return 60;
      return 10;
    };
    return score(right) - score(left);
  })[0];
}

async function readGeneratedImages(response, apiKey, endpoint) {
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (response.ok) {
    const blob = await response.blob();
    const image = await imageBlobToDataUrl(blob, endpoint);
    if (image) return [image];

    const responseText = await blob.text();
    if (contentType.includes("html")) {
      const title = responseText.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim();
      const detail = title ? ` 页面标题：${title.slice(0, 120)}` : " 返回内容是 HTML 页面。";
      throw new Error(`接口返回的是 HTML 页面，不是图片或图像 JSON（Content-Type：${contentType}）。${detail}`);
    }
    let payload = {};
    try {
      payload = responseText ? JSON.parse(responseText) : {};
    } catch {
      payload = { message: responseText };
    }
    const imageSources = readResponseImages(payload);
    if (imageSources.length) return prepareImageSources(imageSources, apiKey, endpoint);
    throw new Error(`接口返回成功，但内容不是图片或图像 JSON（Content-Type：${contentType || "未提供"}）。`);
  }

  const responseText = await response.text();
  let payload = {};
  try {
    payload = responseText ? JSON.parse(responseText) : {};
  } catch {
    payload = { message: responseText };
  }
  if (!response.ok) {
    const message = payload?.error?.message || payload?.message || `请求失败（${response.status}）`;
    const unsupportedModel = message.match(/Model ["']([^"']+)["'] is not supported by any configured account/i);
    if (unsupportedModel) {
      const error = new Error(`中转站账号组不支持模型「${unsupportedModel[1]}」。正在读取该账号组的可用图像模型。`);
      error.code = "MODEL_UNSUPPORTED";
      error.model = unsupportedModel[1];
      throw error;
    }
    throw new Error(message);
  }

  const imageSources = readResponseImages(payload);
  if (!imageSources.length) {
    throw new Error(`接口返回成功，但没有找到图像数据。返回字段：${describeResponse(payload)}。请确认你填写的是生图接口，并检查中转站返回格式。`);
  }
  return prepareImageSources(imageSources, apiKey, endpoint);
}

async function generateImages(event) {
  event.preventDefault();
  setError("");

  const { endpoint, apiKey, model } = getSettings();
  const prompt = elements.prompt.value.trim();
  if (!endpoint || !apiKey) {
    setError("先在设置中填写中转站 endpoint 和 API key。");
    elements.dialog.showModal();
    return;
  }
  if (!prompt) {
    setError("先写下你想看到的画面。");
    elements.prompt.focus();
    return;
  }

  const negativePrompt = elements.negativePrompt.value.trim();
  const requestPrompt = negativePrompt ? `${prompt}\n\nAvoid: ${negativePrompt}` : prompt;
  const requestBody = {
    model,
    prompt: requestPrompt,
    size: elements.size.value,
    quality: elements.quality.value,
    n: Number(elements.count.value),
    response_format: "b64_json"
  };

  elements.stageSize.textContent = elements.size.value.replace("x", " × ");
  elements.loadingDetail.textContent = `${requestBody.size} · ${requestBody.quality}`;
  const job = {
    id: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    prompt,
    model,
    size: requestBody.size,
    quality: requestBody.quality
  };
  state.pendingJobs.push(job);
  const referenceFiles = state.referenceFiles.slice();
  setGenerating(true);
  renderGallery();

  try {
    let images;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await requestImages(endpoint, apiKey, requestBody, referenceFiles);
        images = await readGeneratedImages(response, apiKey, endpoint);
        break;
      } catch (error) {
        if (attempt !== 0 || error.code !== "MODEL_UNSUPPORTED") throw error;
        const modelPayload = await requestAvailableModels(endpoint, apiKey);
        const discoveredModel = chooseImageModel(readModelIds(modelPayload), requestBody.model);
        if (!discoveredModel || discoveredModel === requestBody.model) {
          throw new Error(`${error.message} 请在设置中填写中转站提供的具体图像模型名称。`);
        }
        requestBody.model = discoveredModel;
        job.model = discoveredModel;
        localStorage.setItem(storageKeys.model, discoveredModel);
        elements.model.value = discoveredModel;
        elements.modelName.textContent = discoveredModel;
        if (elements.modelStatus) elements.modelStatus.textContent = discoveredModel;
        elements.loadingDetail.textContent = `已切换模型：${discoveredModel}`;
      }
    }
    setPreviewImages(images);
    const referenceImages = await Promise.all(referenceFiles.map(async (file) => ({
      name: file.name,
      type: file.type,
      data: await fileToDataUrl(file)
    })));
    state.gallery.unshift({
      batchId: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      images,
      prompt,
      model: requestBody.model,
      size: requestBody.size,
      quality: requestBody.quality,
      negativePrompt,
      referenceImages
    });
    galleryRevision += 1;
    await saveGallery();
    if (state.activeJobs === 1) elements.stageStatus.textContent = `${images.length} 张完成`;
  } catch (error) {
    setError(error.message || "请求失败，请检查 endpoint、key 和跨域设置。");
    if (state.activeJobs === 1) elements.stageStatus.textContent = "请求失败";
  } finally {
    state.pendingJobs = state.pendingJobs.filter((pendingJob) => pendingJob.id !== job.id);
    setGenerating(false);
    renderGallery();
  }
}

function openSettings() {
  const { endpoint, apiKey, model } = getSettings();
  elements.endpoint.value = endpoint;
  elements.apiKey.value = apiKey;
  elements.model.value = model;
  elements.dialog.showModal();
}

function closeSettings() {
  if (elements.dialog.open) elements.dialog.close();
}

function saveSettings(event) {
  event.preventDefault();
  const endpoint = normalizeEndpoint(elements.endpoint.value);
  const apiKey = elements.apiKey.value.trim();
  const model = normalizeModel(elements.model.value);
  if (endpoint) localStorage.setItem(storageKeys.endpoint, endpoint);
  else localStorage.removeItem(storageKeys.endpoint);
  if (apiKey) localStorage.setItem(storageKeys.apiKey, apiKey);
  else localStorage.removeItem(storageKeys.apiKey);
  localStorage.setItem(storageKeys.model, model);
  elements.endpoint.value = endpoint;
  updateConnectionStatus();
  elements.dialog.close();
  setError("");
}

function clearSettings() {
  localStorage.removeItem(storageKeys.endpoint);
  localStorage.removeItem(storageKeys.apiKey);
  localStorage.removeItem(storageKeys.model);
  elements.endpoint.value = "";
  elements.apiKey.value = "";
  elements.model.value = defaultModel;
  updateConnectionStatus();
}

function clearGallery() {
  state.gallery = [];
  galleryRevision += 1;
  localStorage.removeItem(storageKeys.gallery);
  galleryWriteQueue = galleryWriteQueue.catch(() => {}).then(async () => {
    await writeRemoteGallery([]).catch(() => {});
    await clearGalleryDb();
  });
  elements.messageList.querySelectorAll(".result-entry").forEach((entry) => entry.remove());
  elements.previewEmpty.hidden = false;
}

elements.form.addEventListener("submit", generateImages);
elements.prompt.addEventListener("input", updatePromptCount);
elements.prompt.addEventListener("input", () => {
  elements.prompt.style.height = "auto";
  elements.prompt.style.height = `${Math.min(elements.prompt.scrollHeight, 180)}px`;
});
elements.prompt.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  elements.form.requestSubmit();
});
elements.size.addEventListener("change", () => {
  elements.stageSize.textContent = elements.size.value.replace("x", " × ");
});
elements.settingsForm.addEventListener("submit", saveSettings);

document.querySelectorAll('[data-action="open-settings"]').forEach((button) => button.addEventListener("click", openSettings));
document.querySelector('[data-action="close-settings"]').addEventListener("click", closeSettings);
document.querySelector('[data-action="save-settings"]').addEventListener("click", saveSettings);
document.querySelector('[data-action="clear-settings"]').addEventListener("click", clearSettings);
elements.dialog.addEventListener("click", (event) => {
  if (event.target === elements.dialog) closeSettings();
});
document.querySelector('[data-action="clear-gallery"]').addEventListener("click", clearGallery);
elements.discoverModels?.addEventListener("click", discoverModels);
elements.referenceInput.addEventListener("change", () => {
  addReferenceFiles(elements.referenceInput.files);
  elements.referenceInput.value = "";
});

function hasImageFiles(event) {
  return Array.from(event.dataTransfer?.items || []).some((item) => item.type.startsWith("image/"));
}

document.addEventListener("dragover", (event) => {
  if (!hasImageFiles(event)) return;
  event.preventDefault();
  document.body.classList.add("is-dragging-reference");
});
document.addEventListener("dragleave", (event) => {
  if (event.clientX <= 0 || event.clientY <= 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight) {
    document.body.classList.remove("is-dragging-reference");
  }
});
document.addEventListener("drop", (event) => {
  if (!hasImageFiles(event)) return;
  event.preventDefault();
  document.body.classList.remove("is-dragging-reference");
  addReferenceFiles(Array.from(event.dataTransfer?.files || []).filter((file) => file.type.startsWith("image/")));
});

elements.promptBox.addEventListener("dragover", (event) => {
  const hasImage = Array.from(event.dataTransfer?.items || []).some((item) => item.type.startsWith("image/"));
  if (!hasImage) return;
  event.preventDefault();
  elements.promptBox.classList.add("is-dragging");
});
elements.promptBox.addEventListener("dragleave", (event) => {
  if (!elements.promptBox.contains(event.relatedTarget)) elements.promptBox.classList.remove("is-dragging");
});
elements.promptBox.addEventListener("drop", (event) => {
  event.preventDefault();
  event.stopPropagation();
  elements.promptBox.classList.remove("is-dragging");
  addReferenceFiles(Array.from(event.dataTransfer?.files || []).filter((file) => file.type.startsWith("image/")));
});
elements.prompt.addEventListener("paste", (event) => {
  const clipboardItems = Array.from(event.clipboardData?.items || []);
  const files = clipboardItems
    .filter((item) => item.type.startsWith("image/"))
    .map((item) => item.getAsFile())
    .filter(Boolean);
  if (!files.length) return;
  if (addReferenceFiles(files)) event.preventDefault();
});
document.querySelector('[data-action="copy-image"]').addEventListener("click", copyImage);
document.querySelector('[data-action="copy-image-url"]').addEventListener("click", copyImageUrl);
document.querySelector('[data-action="close-lightbox"]').addEventListener("click", () => elements.lightboxDialog.close());
elements.lightboxDialog.addEventListener("click", (event) => {
  if (event.target === elements.lightboxDialog) elements.lightboxDialog.close();
});
document.addEventListener("click", (event) => {
  if (!elements.contextMenu.hidden && !elements.contextMenu.contains(event.target)) {
    elements.contextMenu.hidden = true;
  }
});
document.addEventListener("scroll", () => {
  elements.contextMenu.hidden = true;
}, true);
document.querySelectorAll("[data-preset]").forEach((button) => {
  button.addEventListener("click", () => {
    const preset = button.dataset.preset;
    const current = elements.prompt.value.trim();
    elements.prompt.value = current ? `${current}，${preset}` : preset;
    button.classList.add("is-selected");
    updatePromptCount();
    elements.prompt.focus();
  });
});

updatePromptCount();
updateConnectionStatus();
renderGallery();
hydrateGallery();
