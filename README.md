# render room

一个纯前端的可配置图像模型生图工作台，支持 OpenAI Images 兼容格式的中转站。

## 使用

推荐使用本地代理启动，避免浏览器直接从 `file://` 页面请求中转站时被跨域拦截。

```bash
cd /Users/xiaoyang/Documents/ChatGPT/实现/gpt-image-studio
node server.mjs
```

然后打开 `http://localhost:8787`，在右上角「设置」中填写中转站地址、API key 和模型名称。endpoint 可以直接填写中转站首页，例如 `https://api.zhihuilab.com`，保存时会自动补全为 `/v1/images/generations`。也可以继续打开 `index.html`，页面会把请求转给 `127.0.0.1:8787`。

直接打开 `index.html` 也可以尝试请求，但如果浏览器显示 `Failed to fetch`，请改用上面的本地代理方式。

## 分享给不在同一 Wi-Fi 的人

别人要通过链接访问，需要把这个目录部署到有公网地址的 Node.js 主机。部署平台通常会自动提供 `PORT`，也可以手动设置 `IMAGE_STUDIO_PORT`。服务默认监听 `0.0.0.0`，适合被公网反向代理或平台转发。

部署完成后，访问平台提供的 `https://…` 地址即可。每位使用者在自己的浏览器中填写中转站 endpoint、API key 和模型名称。当前生成记录保存在服务目录的 `.image-studio-gallery.json` 中，部署平台需要提供持久磁盘才能长期保留记录。

模型名称默认是 `gpt-image-2.5`，可以改成中转站实际支持的其他模型。如果账号组不支持当前模型，页面会用同一个 key 请求 `/v1/models`，自动选择可用的图像模型并重试一次。

请求体默认包含以下字段：

- `model`，使用设置中填写的模型名称，默认是 `gpt-image-2.5`
- `prompt`
- `size`
- `quality`
- `n`
- `response_format: "b64_json"`

页面会读取 `data[].b64_json`、`data[].url`、`images[]`、`output[]`、Responses 风格的 `result`，以及常见的 `choices[].message` 图片结构。

提示词下方可以上传一张参考图。上传后，页面会把 endpoint 末尾的 `/generations` 自动切换为 `/edits`，并以 multipart 形式发送 `image`、`prompt`、`model`、`size`、`quality` 和 `n` 字段。中转站需要支持图片编辑接口。
