import { createServer } from "node:http";
import { readFile, rename, writeFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)));
const port = Number(process.env.IMAGE_STUDIO_PORT || 8787);
const host = process.env.IMAGE_STUDIO_HOST || "0.0.0.0";
const galleryFile = join(root, ".image-studio-gallery.json");

const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp"
};

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json; charset=utf-8"
  });
  response.end(JSON.stringify(payload));
}

function describeUpstreamUrl(value) {
  try {
    const url = new URL(value);
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return String(value).slice(0, 240);
  }
}

function normalizeEndpoint(endpoint) {
  const value = endpoint.trim().replace(/\/+$/, "");
  if (!value) return "";

  const url = new URL(value);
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

function resolveModelsEndpoint(endpoint) {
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
}

function buildMultipartBody(requestBody, referenceImages) {
  const form = new FormData();
  Object.entries(requestBody).forEach(([key, value]) => form.append(key, String(value)));
  referenceImages.forEach((referenceImage) => {
    const encoded = referenceImage.data.includes(",") ? referenceImage.data.split(",", 2)[1] : referenceImage.data;
    const bytes = Buffer.from(encoded, "base64");
    form.append("image", new Blob([bytes], { type: referenceImage.type || "image/png" }), referenceImage.name || "reference.png");
  });
  return form;
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

async function readGallery(response) {
  try {
    const text = await readFile(galleryFile, "utf8");
    const payload = text ? JSON.parse(text) : {};
    const items = Array.isArray(payload) ? payload : payload.items;
    sendJson(response, 200, { items: Array.isArray(items) ? items.slice(0, 12) : [] });
  } catch (error) {
    if (error.code === "ENOENT") {
      sendJson(response, 200, { items: [] });
      return;
    }
    sendJson(response, 500, { error: { message: "读取本地生成记录失败。" } });
  }
}

async function writeGallery(request, response) {
  let input;
  try {
    input = await readJson(request);
  } catch {
    sendJson(response, 400, { error: { message: "请求体不是有效 JSON。" } });
    return;
  }

  const items = Array.isArray(input.items) ? input.items.slice(0, 12) : [];
  const temporaryFile = `${galleryFile}.${process.pid}.tmp`;
  try {
    await writeFile(temporaryFile, JSON.stringify({ items }), "utf8");
    await rename(temporaryFile, galleryFile);
    sendJson(response, 200, { ok: true, count: items.length });
  } catch {
    sendJson(response, 500, { error: { message: "保存本地生成记录失败。" } });
  }
}

async function proxyGenerate(request, response) {
  let input;
  try {
    input = await readJson(request);
  } catch {
    sendJson(response, 400, { error: { message: "请求体不是有效 JSON。" } });
    return;
  }

  const endpointInput = typeof input.endpoint === "string" ? input.endpoint.trim() : "";
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const requestBody = input.request;
  const referenceImages = Array.isArray(input.referenceImages)
    ? input.referenceImages
    : input.referenceImage
      ? [input.referenceImage]
      : [];
  if (!endpointInput || !apiKey || !requestBody || typeof requestBody !== "object") {
    sendJson(response, 400, { error: { message: "缺少 endpoint、API key 或请求参数。" } });
    return;
  }

  try {
    const endpoint = normalizeEndpoint(endpointInput);
    const endpointUrl = new URL(endpoint);
    if (!/^https?:$/.test(endpointUrl.protocol)) throw new Error("endpoint 必须使用 http 或 https。" );

    const validReferenceImages = referenceImages.filter((image) => image && typeof image.data === "string");
    const hasReferenceImage = validReferenceImages.length > 0;
    const upstream = await fetch(endpointUrl, hasReferenceImage
      ? {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}` },
          body: buildMultipartBody(requestBody, validReferenceImages)
        }
      : {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify(requestBody)
        });
    const contentType = upstream.headers.get("content-type") || "application/json; charset=utf-8";
    const body = await upstream.arrayBuffer();
    response.writeHead(upstream.status, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": contentType
    });
    response.end(Buffer.from(body));
  } catch (error) {
    sendJson(response, 502, { error: { message: error.message || "无法连接中转站。" } });
  }
}

async function proxyImage(request, response) {
  let input;
  try {
    input = await readJson(request);
  } catch {
    sendJson(response, 400, { error: { message: "请求体不是有效 JSON。" } });
    return;
  }

  const imageUrl = typeof input.url === "string" ? input.url.trim() : "";
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!imageUrl) {
    sendJson(response, 400, { error: { message: "缺少图片 URL。" } });
    return;
  }

  try {
    const targetUrl = new URL(imageUrl);
    if (!/^https?:$/.test(targetUrl.protocol)) throw new Error("图片 URL 必须使用 http 或 https。");

    const headers = {
      Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
      "User-Agent": "render-room/1.0"
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const upstream = await fetch(targetUrl, { headers });
    const contentType = upstream.headers.get("content-type") || "application/octet-stream";
    const body = await upstream.arrayBuffer();

    if (!upstream.ok) {
      const detail = Buffer.from(body).toString("utf8").trim();
      let message = `图片地址读取失败（${upstream.status}）。上游地址：${describeUpstreamUrl(upstream.url || imageUrl)}`;
      try {
        const payload = detail ? JSON.parse(detail) : null;
        message = payload?.error?.message || payload?.message || message;
      } catch {
        if (detail) message = `${message}${detail.slice(0, 180)}`;
      }
      sendJson(response, upstream.status, { error: { message } });
      return;
    }

    response.writeHead(200, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Expose-Headers": "X-Image-Upstream-Url, X-Image-Upstream-Status",
      "Cache-Control": "no-store",
      "Content-Type": contentType,
      "X-Image-Upstream-Url": describeUpstreamUrl(upstream.url || imageUrl),
      "X-Image-Upstream-Status": String(upstream.status)
    });
    response.end(Buffer.from(body));
  } catch (error) {
    sendJson(response, 502, { error: { message: error.message || "无法读取图片地址。" } });
  }
}

async function proxyModels(request, response) {
  let input;
  try {
    input = await readJson(request);
  } catch {
    sendJson(response, 400, { error: { message: "请求体不是有效 JSON。" } });
    return;
  }

  const endpointInput = typeof input.endpoint === "string" ? input.endpoint.trim() : "";
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!endpointInput || !apiKey) {
    sendJson(response, 400, { error: { message: "缺少 endpoint 或 API key。" } });
    return;
  }

  try {
    const endpoint = resolveModelsEndpoint(normalizeEndpoint(endpointInput));
    const upstream = await fetch(endpoint, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`
      }
    });
    const contentType = upstream.headers.get("content-type") || "application/json; charset=utf-8";
    const body = await upstream.arrayBuffer();
    response.writeHead(upstream.status, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": contentType
    });
    response.end(Buffer.from(body));
  } catch (error) {
    sendJson(response, 502, { error: { message: error.message || "无法读取模型列表。" } });
  }
}

async function serveStatic(request, response) {
  const requestedPath = request.url === "/" ? "/index.html" : request.url.split("?")[0];
  const filePath = normalize(join(root, requestedPath));
  if (!filePath.startsWith(root)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }

  try {
    const file = await readFile(filePath);
    response.writeHead(200, {
      "Access-Control-Allow-Origin": "*",
      "Content-Type": contentTypes[extname(filePath)] || "application/octet-stream"
    });
    response.end(file);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
}

const server = createServer(async (request, response) => {
  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
    });
    response.end();
    return;
  }
  if (request.method === "GET" && request.url === "/health") {
    sendJson(response, 200, { ok: true });
    return;
  }
  if (request.method === "GET" && request.url === "/api/gallery") {
    await readGallery(response);
    return;
  }
  if (request.method === "POST" && request.url === "/api/gallery") {
    await writeGallery(request, response);
    return;
  }
  if (request.method === "POST" && request.url === "/api/generate") {
    await proxyGenerate(request, response);
    return;
  }
  if (request.method === "POST" && request.url === "/api/image") {
    await proxyImage(request, response);
    return;
  }
  if (request.method === "POST" && request.url === "/api/models") {
    await proxyModels(request, response);
    return;
  }
  if (request.method === "GET") {
    await serveStatic(request, response);
    return;
  }
  response.writeHead(405, { Allow: "GET, POST" });
  response.end("Method not allowed");
});

server.listen(port, host, () => {
  console.log(`render room running at http://${host}:${port}`);
});
