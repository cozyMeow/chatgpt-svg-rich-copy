// ==UserScript==
// @name         ChatGPT 富文本与 SVG 图表增强复制 (PicGo 图床版)
// @namespace    https://github.com/cozyMeow/chatgpt-svg-rich-copy
// @version      3.2.0
// @description  修复 ChatGPT 复制丢失 DIL SVG 图表、内联 SVG 与 Canvas 的问题；支持单条/全部对话一键复制为纯净 Obsidian Markdown（直连本机 PicGo 3.x 图床 + 10MB SHA-256 持久化去重缓存 + 外链图片转存），同时支持富文本复制、单图上传/复制 PNG/SVG 与导出独立 HTML。
// @author       Henry
// @license      MIT
// @homepageURL  https://github.com/cozyMeow/chatgpt-svg-rich-copy
// @supportURL   https://github.com/cozyMeow/chatgpt-svg-rich-copy/issues
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      127.0.0.1
// @connect      localhost
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  const NS = 'cgpt-svgfix';
  const STYLE_ID = `${NS}-styles`;
  const DEFAULT_PICGO_URL = 'http://127.0.0.1:36677/upload';
  const STORAGE_PICGO_KEY = 'picgo_upload_url';
  const STORAGE_CACHE_KEY = 'picgo_hash_cache_v1';
  const MAX_CACHE_BYTES = 10 * 1024 * 1024; // 10 MB 持久化 LRU 上限（约可存 5 万+ 条）

  const timers = new WeakMap();
  const uploadedUrlCache = new WeakMap();
  let persistentCache = null;
  let idSeq = 0;
  let lastAnnouncement = '';

  function loadPersistentCache() {
    if (persistentCache) return persistentCache;
    try {
      const raw = typeof GM_getValue === 'function' ? GM_getValue(STORAGE_CACHE_KEY, '{}') : '{}';
      persistentCache = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {});
    } catch {
      persistentCache = {};
    }
    return persistentCache;
  }

  function savePersistentCache() {
    if (typeof GM_setValue !== 'function' || !persistentCache) return;
    let serialized = JSON.stringify(persistentCache);
    if (serialized.length > MAX_CACHE_BYTES) {
      const targetBytes = Math.floor(MAX_CACHE_BYTES * 0.9);
      const keys = Object.keys(persistentCache);
      for (const k of keys) {
        delete persistentCache[k];
        serialized = JSON.stringify(persistentCache);
        if (serialized.length <= targetBytes) break;
      }
    }
    GM_setValue(STORAGE_CACHE_KEY, serialized);
  }

  function getCachedUrl(key) {
    const cache = loadPersistentCache();
    const url = cache[key];
    if (!url) return null;
    // LRU 提升：移到末尾表示最近使用
    delete cache[key];
    cache[key] = url;
    return url;
  }

  function setCachedUrl(key, url) {
    if (!key || !url) return;
    const cache = loadPersistentCache();
    delete cache[key];
    cache[key] = url;
    savePersistentCache();
  }

  async function sha256Hex(input) {
    let buffer;
    if (typeof input === 'string') {
      buffer = new TextEncoder().encode(input);
    } else if (input instanceof Blob) {
      buffer = await input.arrayBuffer();
    } else {
      buffer = input;
    }
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function getPicGoUrl() {
    try {
      return typeof GM_getValue === 'function'
        ? GM_getValue(STORAGE_PICGO_KEY, DEFAULT_PICGO_URL)
        : DEFAULT_PICGO_URL;
    } catch {
      return DEFAULT_PICGO_URL;
    }
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('设置 PicGo 上传地址', () => {
      const current = getPicGoUrl();
      const next = window.prompt('请输入 PicGo Server 上传地址（默认 http://127.0.0.1:36677/upload）:', current);
      if (next && next.trim()) {
        GM_setValue(STORAGE_PICGO_KEY, next.trim());
        window.alert(`已保存 PicGo 上传地址：\n${next.trim()}`);
      }
    });

    GM_registerMenuCommand('查看 / 清空图床去重缓存', () => {
      const cache = loadPersistentCache();
      const count = Object.keys(cache).length;
      const bytes = JSON.stringify(cache).length;
      const sizeStr = bytes > 1024 * 1024
        ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
        : `${(bytes / 1024).toFixed(1)} KB`;
      if (window.confirm(`当前已缓存 ${count} 条图床去重记录（占用 ${sizeStr} / 上限 10 MB）。\n\n是否清空全部缓存？`)) {
        persistentCache = {};
        GM_setValue(STORAGE_CACHE_KEY, '{}');
        window.alert('已清空图床去重缓存。');
      }
    });
  }

  const STYLE_CSS = `
    .${NS}-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: flex-end;
      gap: 6px;
      margin-top: 10px;
      padding-top: 6px;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }

    .${NS}-action {
      position: relative;
      display: inline-flex;
      align-items: center;
    }

    .${NS}-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      min-inline-size: 24px;
      min-block-size: 28px;
      padding: 4px 10px;
      border: 1px solid rgba(128, 128, 128, 0.35);
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.92);
      color: #1f2937;
      font-size: 12px;
      font-weight: 500;
      line-height: 1.2;
      cursor: pointer;
      user-select: none;
      transition: background-color 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
    }

    html.dark .${NS}-btn,
    [data-theme="dark"] .${NS}-btn {
      background: rgba(33, 33, 33, 0.92);
      color: #f3f4f6;
      border-color: rgba(255, 255, 255, 0.22);
    }

    .${NS}-btn:hover {
      background: #f3f4f6;
      border-color: rgba(16, 163, 127, 0.65);
    }

    html.dark .${NS}-btn:hover,
    [data-theme="dark"] .${NS}-btn:hover {
      background: #2f2f2f;
      border-color: rgba(16, 163, 127, 0.8);
    }

    .${NS}-btn:focus-visible {
      outline: 2px solid #10a37f;
      outline-offset: 2px;
    }

    .${NS}-btn[data-copied] {
      border-color: #16a34a;
      color: #15803d;
    }

    html.dark .${NS}-btn[data-copied],
    [data-theme="dark"] .${NS}-btn[data-copied] {
      color: #4ade80;
    }

    .${NS}-btn[data-failed] {
      border-color: #dc2626;
      color: #b91c1c;
    }

    html.dark .${NS}-btn[data-failed],
    [data-theme="dark"] .${NS}-btn[data-failed] {
      color: #f87171;
    }

    .${NS}-tip {
      position: absolute;
      inset-block-end: calc(100% + 6px);
      inset-inline-end: 0;
      padding: 3px 8px;
      border-radius: 6px;
      background: #111827;
      color: #ffffff;
      font-size: 11px;
      line-height: 1.4;
      white-space: nowrap;
      pointer-events: none;
      opacity: 0;
      transform: translateY(2px);
      transition: opacity 0.15s ease, transform 0.15s ease;
      z-index: 40;
    }

    .${NS}-btn[data-copied] + .${NS}-tip,
    .${NS}-btn[data-failed] + .${NS}-tip {
      opacity: 1;
      transform: translateY(0);
    }

    .${NS}-chart-host {
      position: relative;
    }

    .${NS}-chart-tools {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 4px;
      margin-top: 6px;
      z-index: 20;
    }

    @media (hover: hover) {
      .${NS}-chart-tools {
        position: absolute;
        inset-block-end: 8px;
        inset-inline-end: 8px;
        margin-top: 0;
      }

      .${NS}-chart-tools .${NS}-btn {
        opacity: 0;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.14);
      }

      .${NS}-chart-host:hover .${NS}-chart-tools .${NS}-btn,
      .${NS}-chart-host:focus-within .${NS}-chart-tools .${NS}-btn,
      .${NS}-chart-tools .${NS}-btn:focus-visible,
      .${NS}-chart-tools .${NS}-btn[data-copied],
      .${NS}-chart-tools .${NS}-btn[data-failed] {
        opacity: 1;
      }
    }

    .${NS}-floating {
      position: fixed;
      inset-block-start: 60px;
      inset-inline-end: 18px;
      z-index: 9990;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }

    .${NS}-floating .${NS}-btn {
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12);
      backdrop-filter: blur(8px);
    }

    .${NS}-floating .${NS}-tip {
      inset-block-end: auto;
      inset-block-start: calc(100% + 6px);
    }

    @media (prefers-reduced-motion: reduce) {
      .${NS}-btn,
      .${NS}-tip {
        transition: opacity 0.1s linear;
        transform: none;
      }
    }
  `;

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_CSS;
    document.head.appendChild(style);
  }

  function ensureId(el) {
    if (!el.id) {
      idSeq += 1;
      el.id = `${NS}-target-${idSeq}`;
    }
    return el.id;
  }

  function report(button, ok, label) {
    const tip = button.nextElementSibling;
    clearTimeout(timers.get(button));
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');

    let message = label || (ok ? '已复制' : '操作失败');
    if (message === lastAnnouncement) {
      message += '\u00A0';
    }
    lastAnnouncement = message;

    if (tip) tip.textContent = '';
    void button.offsetWidth;
    button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
    if (tip) {
      requestAnimationFrame(() => {
        tip.textContent = message;
      });
    }

    timers.set(
      button,
      setTimeout(() => {
        button.removeAttribute('data-copied');
        button.removeAttribute('data-failed');
        if (tip) tip.textContent = '';
      }, 2500)
    );
  }

  function decodeBase64Utf8(b64) {
    const bin = atob(b64.replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder('utf-8').decode(bytes);
  }

  function extractSvgSourceFromImg(img) {
    const rawSrc = img.getAttribute('src') || '';
    if (!rawSrc.startsWith('data:image/svg+xml')) return null;
    const commaIdx = rawSrc.indexOf(',');
    if (commaIdx === -1) return null;
    const meta = rawSrc.slice(0, commaIdx).toLowerCase();
    const payload = rawSrc.slice(commaIdx + 1);
    return meta.includes(';base64')
      ? decodeBase64Utf8(payload)
      : decodeURIComponent(payload);
  }

  const INLINE_SVG_PROPS = [
    'color', 'fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-opacity',
    'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'opacity',
    'font-family', 'font-size', 'font-weight', 'font-style', 'text-anchor',
    'dominant-baseline', 'letter-spacing',
  ];

  function serializeInlineSvg(svg) {
    const clone = svg.cloneNode(true);
    const originals = [svg, ...svg.querySelectorAll('*')];
    const copies = [clone, ...clone.querySelectorAll('*')];

    for (let i = 0; i < originals.length; i++) {
      const cs = getComputedStyle(originals[i]);
      for (const prop of INLINE_SVG_PROPS) {
        const val = cs.getPropertyValue(prop);
        if (val) copies[i].style.setProperty(prop, val);
      }
    }

    if (!clone.getAttribute('xmlns')) {
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    }
    return new XMLSerializer().serializeToString(clone);
  }

  function getVisualDimensions(el, svgEl) {
    const rect = el.getBoundingClientRect();
    let width = Math.round(rect.width);
    let height = Math.round(rect.height);

    const vb = svgEl?.getAttribute('viewBox');
    if (vb) {
      const parts = vb.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        if (!width || width < 40) width = Math.max(Math.round(parts[2]), 480);
        height = Math.round(width * (parts[3] / parts[2]));
      }
    }

    if (!width || width < 40) width = 640;
    if (!height || height < 40) height = 400;
    return { width, height };
  }

  function normalizeSvgForLightExport(svgXml, hostEl) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgXml, 'image/svg+xml');
    if (doc.querySelector('parsererror')) {
      throw new Error('SVG 解析失败');
    }
    const svgEl = doc.documentElement;
    if (!svgEl.getAttribute('xmlns')) {
      svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    }

    const { width, height } = getVisualDimensions(hostEl, svgEl);
    svgEl.setAttribute('width', String(width));
    svgEl.setAttribute('height', String(height));

    const prevStyle = svgEl.getAttribute('style') || '';
    const cleanedStyle = prevStyle.replace(/color\s*:[^;]+;?/gi, '');
    svgEl.setAttribute('style', `${cleanedStyle};color:#111827;`);

    return {
      xml: new XMLSerializer().serializeToString(svgEl),
      width,
      height,
    };
  }

  async function renderSvgXmlToPng(svgXml, hostEl) {
    const { xml, width, height } = normalizeSvgForLightExport(svgXml, hostEl);
    const svgBlob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);

    try {
      const img = new Image();
      img.decoding = 'async';
      img.src = url;
      await img.decode();

      const scale = Math.min(2, Math.max(2, Math.ceil(window.devicePixelRatio || 2)));
      const pad = 16;
      const canvas = document.createElement('canvas');
      canvas.width = (width + pad * 2) * scale;
      canvas.height = (height + pad * 2) * scale;

      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, pad * scale, pad * scale, width * scale, height * scale);

      const dataUrl = canvas.toDataURL('image/png');
      const pngBlob = await new Promise((resolve, reject) => {
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error('Canvas toBlob 失败'))),
          'image/png'
        );
      });

      return { dataUrl, pngBlob, width, height, svgXml: xml };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function visualElementToPng(el) {
    if (el.tagName === 'IMG') {
      const svgXml = extractSvgSourceFromImg(el);
      if (!svgXml) throw new Error('非 data:image/svg+xml 图片');
      return renderSvgXmlToPng(svgXml, el);
    }
    if (el.tagName.toLowerCase() === 'svg') {
      const svgXml = serializeInlineSvg(el);
      return renderSvgXmlToPng(svgXml, el);
    }
    if (el.tagName === 'CANVAS') {
      const rect = el.getBoundingClientRect();
      const dataUrl = el.toDataURL('image/png');
      const pngBlob = await new Promise((resolve, reject) => {
        el.toBlob(
          (b) => (b ? resolve(b) : reject(new Error('Canvas 导出失败'))),
          'image/png'
        );
      });
      return {
        dataUrl,
        pngBlob,
        width: Math.round(rect.width) || el.width,
        height: Math.round(rect.height) || el.height,
        svgXml: null,
      };
    }
    throw new Error('不支持的图表元素');
  }

  function uploadPngBlobToPicGo(pngBlob, filename) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(new Error('缺少 GM_xmlhttpRequest 权限，请检查油猴脚本头部配置'));
        return;
      }

      const formData = new FormData();
      formData.append('files', pngBlob, filename);

      GM_xmlhttpRequest({
        method: 'POST',
        url: getPicGoUrl(),
        data: formData,
        timeout: 30000,
        onload(res) {
          try {
            const json = JSON.parse(res.responseText || '{}');
            const url = Array.isArray(json.result) ? json.result[0] : json.result;
            if (res.status === 200 && json.success && url) {
              resolve(url);
            } else {
              reject(new Error(json.message || json.msg || `PicGo 返回异常 (${res.status})`));
            }
          } catch {
            reject(new Error(`PicGo 响应解析失败 (${res.status})`));
          }
        },
        onerror() {
          reject(new Error('无法连接本机 PicGo（请确认 PicGo 已启动且开启 36677 端口）'));
        },
        ontimeout() {
          reject(new Error('PicGo 上传超时'));
        },
      });
    });
  }

  function fetchRemoteImageBlob(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(new Error('缺少 GM_xmlhttpRequest 权限'));
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        responseType: 'blob',
        timeout: 20000,
        onload(res) {
          if (res.status >= 200 && res.status < 300 && res.response instanceof Blob && res.response.size > 0) {
            resolve(res.response);
          } else {
            reject(new Error(`外链图片拉取失败 (${res.status})`));
          }
        },
        onerror() {
          reject(new Error('外链图片请求失败'));
        },
        ontimeout() {
          reject(new Error('外链图片拉取超时'));
        },
      });
    });
  }

  function guessExtFromMimeOrUrl(mime, url) {
    const m = (mime || '').toLowerCase();
    if (m.includes('png')) return 'png';
    if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
    if (m.includes('webp')) return 'webp';
    if (m.includes('gif')) return 'gif';
    if (m.includes('svg')) return 'svg';
    const match = (url || '').match(/\.([a-zA-Z0-9]{2,5})(?:[?#]|$)/);
    return match ? match[1].toLowerCase() : 'png';
  }

  function isOwnImageHostUrl(url) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      return host.includes('res.cloudinary.com');
    } catch {
      return false;
    }
  }

  function isEligibleRemoteImage(img) {
    const src = img.getAttribute('src') || '';
    if (!/^https?:\/\//i.test(src)) return false;
    if (src.includes('/s2/favicons') || isOwnImageHostUrl(src)) return false;
    const rect = img.getBoundingClientRect();
    if ((rect.width > 0 && rect.width <= 24) && (rect.height > 0 && rect.height <= 24)) return false;
    if (img.naturalWidth > 0 && img.naturalWidth <= 24 && img.naturalHeight <= 24) return false;
    return true;
  }

  async function ensureRemoteImageUploadedToPicGo(imgEl) {
    const src = imgEl.getAttribute('src') || '';
    const urlHash = await sha256Hex(`url:${src}`);
    const cachedByUrl = getCachedUrl(urlHash);
    if (cachedByUrl) return cachedByUrl;

    const blob = await fetchRemoteImageBlob(src);
    const contentHash = await sha256Hex(blob);
    const cachedByContent = getCachedUrl(contentHash);
    if (cachedByContent) {
      setCachedUrl(urlHash, cachedByContent);
      return cachedByContent;
    }

    const ext = guessExtFromMimeOrUrl(blob.type, src);
    const filename = `chatgpt-remote-${contentHash.slice(0, 12)}.${ext}`;
    const uploadedUrl = await uploadPngBlobToPicGo(blob, filename);
    setCachedUrl(contentHash, uploadedUrl);
    setCachedUrl(urlHash, uploadedUrl);
    return uploadedUrl;
  }

  async function ensureChartUploadedToPicGo(chartEl) {
    if (uploadedUrlCache.has(chartEl)) {
      return uploadedUrlCache.get(chartEl);
    }

    // SVG 类图表优先按源码哈希查持久化缓存，命中则 0ms 复用，连 Canvas 都不必重绘
    let preHash = null;
    if (chartEl.tagName === 'IMG') {
      const svgXml = extractSvgSourceFromImg(chartEl);
      if (svgXml) preHash = await sha256Hex(`svg:${svgXml}`);
    } else if (chartEl.tagName.toLowerCase() === 'svg') {
      preHash = await sha256Hex(`svg:${serializeInlineSvg(chartEl)}`);
    }

    if (preHash) {
      const persistedUrl = getCachedUrl(preHash);
      if (persistedUrl) {
        const rect = chartEl.getBoundingClientRect();
        const cached = { url: persistedUrl, width: Math.round(rect.width) || 640 };
        uploadedUrlCache.set(chartEl, cached);
        return cached;
      }
    }

    const { pngBlob, width } = await visualElementToPng(chartEl);
    const contentHash = preHash || (await sha256Hex(pngBlob));
    const persistedByBlob = getCachedUrl(contentHash);
    if (persistedByBlob) {
      const cached = { url: persistedByBlob, width };
      uploadedUrlCache.set(chartEl, cached);
      return cached;
    }

    const filename = `chatgpt-diagram-${contentHash.slice(0, 12)}.png`;
    const url = await uploadPngBlobToPicGo(pngBlob, filename);
    setCachedUrl(contentHash, url);
    const cached = { url, width };
    uploadedUrlCache.set(chartEl, cached);
    return cached;
  }

  function isChartSvg(svg) {
    if (svg.closest(`button, a, [role="button"], .${NS}-bar, .${NS}-chart-tools`)) {
      return false;
    }
    const rect = svg.getBoundingClientRect();
    return rect.width >= 48 && rect.height >= 48;
  }

  function isChartSvgImg(img) {
    const src = img.getAttribute('src') || '';
    return img.getAttribute('data-d-component') === 'svg' || src.startsWith('data:image/svg+xml');
  }

  function findChartsIn(root) {
    const charts = [];
    root.querySelectorAll('img[data-d-component="svg"], img[src^="data:image/svg+xml"]').forEach((img) => {
      if (isChartSvgImg(img)) charts.push(img);
    });
    root.querySelectorAll('svg').forEach((svg) => {
      if (isChartSvg(svg)) charts.push(svg);
    });
    root.querySelectorAll('canvas').forEach((canvas) => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width >= 48 && rect.height >= 48) charts.push(canvas);
    });
    return charts;
  }

  function getContentRoot(messageEl) {
    return (
      messageEl.querySelector('[data-dil-response]') ||
      messageEl.querySelector('[data-response-body]') ||
      messageEl.querySelector('.markdown') ||
      messageEl
    );
  }

  async function prepareCleanClone(messageEl, { usePicGo = false, allowBase64Fallback = true } = {}) {
    const sourceRoot = getContentRoot(messageEl);
    const clone = sourceRoot.cloneNode(true);

    clone
      .querySelectorAll(
        `.${NS}-bar, .${NS}-chart-tools, [data-markdown-copy="exclude"], button, script, style, textarea, .sr-only`
      )
      .forEach((el) => el.remove());

    // 还原纯净代码块
    clone.querySelectorAll('[data-chatgpt-copy-code]').forEach((codeWrap) => {
      const rawCode = codeWrap.getAttribute('data-chatgpt-copy-code');
      if (!rawCode) return;
      const langAttr =
        codeWrap.getAttribute('data-language') ||
        codeWrap.querySelector('code')?.className?.match(/language-([\w-]+)/)?.[1] ||
        '';
      const pre = document.createElement('pre');
      pre.setAttribute('data-lang', langAttr);
      pre.style.cssText =
        'background:#f6f8fa;border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;line-height:1.5;color:#111827;';
      const code = document.createElement('code');
      if (langAttr) code.className = `language-${langAttr}`;
      code.textContent = rawCode.replace(/^\n/, '');
      pre.appendChild(code);
      codeWrap.replaceWith(pre);
    });

    async function resolveChartSrc(origEl) {
      if (usePicGo) {
        try {
          const { url, width } = await ensureChartUploadedToPicGo(origEl);
          return { src: url, width, uploaded: true };
        } catch (err) {
          if (!allowBase64Fallback) throw err;
          console.warn('[ChatGPT SVG Rich Copy] PicGo 上传失败，降级为 Base64:', err);
        }
      }
      const res = await visualElementToPng(origEl);
      return { src: res.dataUrl, width: res.width, uploaded: false };
    }

    let uploadedCount = 0;

    // 1. DIL <img data-d-component="svg"> 与 data:image/svg+xml
    const origSvgImgs = [
      ...sourceRoot.querySelectorAll('img[data-d-component="svg"], img[src^="data:image/svg+xml"]'),
    ];
    const cloneSvgImgs = [
      ...clone.querySelectorAll('img[data-d-component="svg"], img[src^="data:image/svg+xml"]'),
    ];
    for (let i = 0; i < Math.min(origSvgImgs.length, cloneSvgImgs.length); i++) {
      const { src, width, uploaded } = await resolveChartSrc(origSvgImgs[i]);
      if (uploaded) uploadedCount += 1;
      const pngImg = document.createElement('img');
      pngImg.src = src;
      pngImg.width = width;
      pngImg.alt = origSvgImgs[i].getAttribute('alt') || 'ChatGPT Diagram';
      pngImg.style.cssText =
        'display:block;max-width:100%;height:auto;margin:8px auto;border:1px solid #e5e7eb;border-radius:8px;background:#ffffff;';
      cloneSvgImgs[i].replaceWith(pngImg);
    }

    // 2. 内联 <svg>
    const origSvgs = [...sourceRoot.querySelectorAll('svg')];
    const cloneSvgs = [...clone.querySelectorAll('svg')];
    for (let i = 0; i < Math.min(origSvgs.length, cloneSvgs.length); i++) {
      if (!isChartSvg(origSvgs[i])) {
        cloneSvgs[i].remove();
        continue;
      }
      const { src, width, uploaded } = await resolveChartSrc(origSvgs[i]);
      if (uploaded) uploadedCount += 1;
      const pngImg = document.createElement('img');
      pngImg.src = src;
      pngImg.width = width;
      pngImg.alt = 'ChatGPT Inline SVG';
      pngImg.style.cssText =
        'display:block;max-width:100%;height:auto;margin:8px auto;border:1px solid #e5e7eb;border-radius:8px;background:#ffffff;';
      cloneSvgs[i].replaceWith(pngImg);
    }

    // 3. <canvas>
    const origCanvases = [...sourceRoot.querySelectorAll('canvas')];
    const cloneCanvases = [...clone.querySelectorAll('canvas')];
    for (let i = 0; i < Math.min(origCanvases.length, cloneCanvases.length); i++) {
      const { src, width, uploaded } = await resolveChartSrc(origCanvases[i]);
      if (uploaded) uploadedCount += 1;
      const pngImg = document.createElement('img');
      pngImg.src = src;
      pngImg.width = width;
      pngImg.alt = 'ChatGPT Canvas Chart';
      pngImg.style.cssText =
        'display:block;max-width:100%;height:auto;margin:8px auto;border:1px solid #e5e7eb;border-radius:8px;background:#ffffff;';
      cloneCanvases[i].replaceWith(pngImg);
    }

    // 4. 外链图片（http/https）自动转存 PicGo 图床（拉取失败时静默保留原外链）
    if (usePicGo) {
      const origRemoteImgs = [...sourceRoot.querySelectorAll('img')].filter(isEligibleRemoteImage);
      const cloneRemoteImgs = [...clone.querySelectorAll('img')].filter((img) => {
        const src = img.getAttribute('src') || '';
        return /^https?:\/\//i.test(src) && !src.includes('/s2/favicons') && !isOwnImageHostUrl(src);
      });
      const cloneBySrc = new Map();
      cloneRemoteImgs.forEach((img) => {
        const src = img.getAttribute('src');
        if (!cloneBySrc.has(src)) cloneBySrc.set(src, []);
        cloneBySrc.get(src).push(img);
      });

      const handledSrcs = new Set();
      for (const origImg of origRemoteImgs) {
        const src = origImg.getAttribute('src');
        if (!src || handledSrcs.has(src)) continue;
        handledSrcs.add(src);
        try {
          const uploadedUrl = await ensureRemoteImageUploadedToPicGo(origImg);
          const targets = cloneBySrc.get(src) || [];
          targets.forEach((el) => {
            el.src = uploadedUrl;
          });
          uploadedCount += 1;
        } catch (err) {
          console.warn('[ChatGPT SVG Rich Copy] 外链图片转存失败，保留原链接:', src, err);
        }
      }
    }

    return { sourceRoot, clone, uploadedCount };
  }

  function serializeTableToMarkdown(table) {
    const rows = [...table.querySelectorAll('tr')].map((tr) =>
      [...tr.querySelectorAll('th, td')].map((cell) =>
        nodeToMarkdown(cell).replace(/\s*\n+\s*/g, '<br>').replace(/\|/g, '\\|').trim()
      )
    );
    if (rows.length === 0) return '';
    const colCount = Math.max(...rows.map((r) => r.length));
    const padRow = (r) => {
      const copy = [...r];
      while (copy.length < colCount) copy.push('');
      return `| ${copy.join(' | ')} |`;
    };
    const header = padRow(rows[0]);
    const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
    const body = rows.slice(1).map(padRow);
    return `\n\n${[header, sep, ...body].join('\n')}\n\n`;
  }

  function nodeToMarkdown(node, listDepth = 0) {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.nodeValue || '';
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const tag = node.tagName.toLowerCase();

    if (tag === 'br') return '\n';
    if (tag === 'hr') return '\n\n---\n\n';

    if (tag === 'img') {
      const src = node.getAttribute('src') || '';
      if (!src) return '';
      // 跳过极小的网站 favicon
      const w = Number(node.getAttribute('width') || 0);
      if ((w > 0 && w <= 20) || src.includes('/s2/favicons')) return '';
      const alt = (node.getAttribute('alt') || '').replace(/[\[\]]/g, '');
      return `\n\n![${alt}](${src})\n\n`;
    }

    if (tag === 'pre') {
      const codeEl = node.querySelector('code') || node;
      const lang =
        node.getAttribute('data-lang') ||
        codeEl.className?.match(/language-([\w-]+)/)?.[1] ||
        '';
      const codeText = (codeEl.textContent || '').replace(/\n$/, '');
      return `\n\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
    }

    if (tag === 'code') {
      const text = node.textContent || '';
      if (text.includes('`')) return `\`\` ${text} \`\``;
      return `\`${text}\``;
    }

    if (tag === 'table') {
      return serializeTableToMarkdown(node);
    }

    if (tag === 'ul' || tag === 'ol') {
      const items = [...node.children].filter((c) => c.tagName.toLowerCase() === 'li');
      const indent = '  '.repeat(listDepth);
      const lines = items.map((li, idx) => {
        const prefix = tag === 'ol' ? `${idx + 1}. ` : '- ';
        const inner = [...li.childNodes]
          .map((child) => nodeToMarkdown(child, listDepth + 1))
          .join('')
          .trim()
          .replace(/\n{2,}/g, `\n${indent}  `);
        return `${indent}${prefix}${inner}`;
      });
      return `\n\n${lines.join('\n')}\n\n`;
    }

    const childrenMd = [...node.childNodes].map((c) => nodeToMarkdown(c, listDepth)).join('');

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      return `\n\n${'#'.repeat(level)} ${childrenMd.trim()}\n\n`;
    }
    if (tag === 'strong' || tag === 'b') {
      const t = childrenMd.trim();
      return t ? `**${t}**` : '';
    }
    if (tag === 'em' || tag === 'i') {
      const t = childrenMd.trim();
      return t ? `*${t}*` : '';
    }
    if (tag === 'del' || tag === 's') {
      const t = childrenMd.trim();
      return t ? `~~${t}~~` : '';
    }
    if (tag === 'a') {
      const href = node.getAttribute('href') || '';
      const text = childrenMd.trim() || href;
      if (!href) return text;
      return `[${text}](${href})`;
    }
    if (tag === 'blockquote') {
      const quoted = childrenMd
        .trim()
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      return `\n\n${quoted}\n\n`;
    }
    if (tag === 'p' || tag === 'figcaption') {
      const t = childrenMd.trim();
      return t ? `\n\n${t}\n\n` : '';
    }
    if (node.getAttribute('data-d-component') === 'caption') {
      const t = childrenMd.trim();
      return t ? `\n*${t}*\n\n` : '';
    }

    return childrenMd;
  }

  function cloneToCleanMarkdown(clone) {
    return nodeToMarkdown(clone)
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function formatCloneForRichHtml(clone) {
    clone.querySelectorAll('table').forEach((table) => {
      table.style.cssText =
        'border-collapse:collapse;width:100%;margin:12px 0;font-size:14px;border:1px solid #d1d5db;';
      table.querySelectorAll('th, td').forEach((cell) => {
        cell.style.cssText = 'border:1px solid #d1d5db;padding:6px 10px;text-align:left;vertical-align:top;';
      });
      table.querySelectorAll('th').forEach((th) => {
        th.style.backgroundColor = '#f9fafb';
        th.style.fontWeight = '600';
      });
    });

    clone.querySelectorAll('[class]').forEach((el) => {
      if (!el.matches('img, pre, code, table, th, td')) {
        el.removeAttribute('class');
      }
    });

    return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;line-height:1.65;color:#111827;">${clone.innerHTML}</div>`;
  }

  function fallbackCopyText(text) {
    const previousFocus = document.activeElement;
    const field = Object.assign(document.createElement('textarea'), { value: text });
    field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
    document.body.append(field);
    field.select();
    try {
      return document.execCommand('copy');
    } finally {
      field.remove();
      previousFocus?.focus?.({ preventScroll: true });
    }
  }

  async function writeTextClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // 上传图床耗时超过浏览器用户手势有效期（约 5s）时，优先走油猴特权剪贴板 API，不受手势过期和失焦限制
      if (typeof GM_setClipboard === 'function') {
        GM_setClipboard(text, 'text');
        return;
      }
      if (!fallbackCopyText(text)) throw new Error('文本剪贴板写入失败');
    }
  }

  async function writeRichClipboard(html, plainText) {
    try {
      const item = new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([plainText], { type: 'text/plain' }),
      });
      await navigator.clipboard.write([item]);
      return;
    } catch {
      if (typeof GM_setClipboard === 'function') {
        GM_setClipboard(html, 'html');
        return;
      }
      throw new Error('富文本剪贴板写入失败');
    }
  }

  async function writeImageClipboard(pngPromise) {
    try {
      const item = new ClipboardItem({
        'image/png': pngPromise.then(({ pngBlob }) => pngBlob),
      });
      await navigator.clipboard.write([item]);
    } catch {
      const { pngBlob } = await pngPromise;
      const item = new ClipboardItem({ 'image/png': pngBlob });
      await navigator.clipboard.write([item]);
    }
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  function createActionButton({ command, targetId, text, ariaLabel }) {
    const wrap = document.createElement('span');
    wrap.className = `${NS}-action`;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `${NS}-btn`;
    btn.setAttribute('command', command);
    btn.setAttribute('commandfor', targetId);
    if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
    btn.textContent = text;

    const tip = document.createElement('span');
    tip.className = `${NS}-tip`;
    tip.setAttribute('role', 'status');

    wrap.append(btn, tip);
    return wrap;
  }

  async function buildAllConversationMarkdown(onProgress) {
    const turns = findAllConversationTurns();
    if (turns.length === 0) {
      throw new Error('当前页面未检测到对话内容');
    }

    const title = (document.title || 'ChatGPT 对话').replace(/\s*[-–—]\s*ChatGPT\s*$/i, '').trim() || 'ChatGPT 对话';
    const sections = [`# ${title}\n\n> 来源：${location.href}`];
    let totalUploaded = 0;

    for (let i = 0; i < turns.length; i++) {
      const { role, el } = turns[i];
      if (typeof onProgress === 'function') {
        onProgress(i + 1, turns.length);
      }

      if (role === 'user') {
        const { clone, uploadedCount } = await prepareCleanClone(el, {
          usePicGo: true,
          allowBase64Fallback: true,
        });
        totalUploaded += uploadedCount;
        const md = cloneToCleanMarkdown(clone) || el.innerText.trim();
        if (md) {
          sections.push(`## 🧑 User\n\n${md}`);
        }
      } else {
        const { clone, uploadedCount } = await prepareCleanClone(el, {
          usePicGo: true,
          allowBase64Fallback: false,
        });
        totalUploaded += uploadedCount;
        const md = cloneToCleanMarkdown(clone);
        if (md) {
          sections.push(`## 🤖 ChatGPT\n\n${md}`);
        }
      }
    }

    return {
      markdown: sections.join('\n\n---\n\n'),
      turnCount: turns.length,
      totalUploaded,
    };
  }

  async function handleCommand(button, target, command) {
    const originalText = button.textContent;
    try {
      if (command === '--cgpt-copy-all-md') {
        const { markdown, turnCount, totalUploaded } = await buildAllConversationMarkdown(
          (idx, total) => {
            button.textContent = `⏳ 正在处理 ${idx}/${total}...`;
          }
        );
        await writeTextClipboard(markdown);
        button.textContent = originalText;
        report(
          button,
          true,
          totalUploaded > 0
            ? `已复制 ${turnCount} 条对话（含 ${totalUploaded} 图）`
            : `已复制全部 ${turnCount} 条对话`
        );
        return;
      }

      if (command === '--cgpt-copy-md-picgo') {
        button.textContent = '⏳ 上传图床中...';
        const { clone, uploadedCount } = await prepareCleanClone(target, {
          usePicGo: true,
          allowBase64Fallback: false,
        });
        const md = cloneToCleanMarkdown(clone);
        await writeTextClipboard(md);
        button.textContent = originalText;
        report(
          button,
          true,
          uploadedCount > 0 ? `已传 ${uploadedCount} 图并复制 MD` : '已复制纯净 Markdown'
        );
        return;
      }

      if (command === '--cgpt-copy-rich') {
        button.textContent = '⏳ 处理中...';
        const { clone, uploadedCount } = await prepareCleanClone(target, {
          usePicGo: true,
          allowBase64Fallback: true,
        });
        const html = formatCloneForRichHtml(clone);
        const plainText = cloneToCleanMarkdown(clone);
        await writeRichClipboard(html, plainText);
        button.textContent = originalText;
        report(
          button,
          true,
          uploadedCount > 0 ? `已复制富文本 (${uploadedCount} 图直链)` : '已复制富文本'
        );
        return;
      }

      if (command === '--cgpt-export-html') {
        const { clone } = await prepareCleanClone(target, {
          usePicGo: false,
          allowBase64Fallback: true,
        });
        const html = formatCloneForRichHtml(clone);
        const title = (document.title || 'ChatGPT-Export').replace(/[\\/:*?"<>|]+/g, '_');
        const fullDoc = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title}</title>
<style>
  body { max-width: 860px; margin: 32px auto; padding: 0 20px; background: #ffffff; color: #111827; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.7; }
  img { max-width: 100%; height: auto; }
  pre { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid #d1d5db; padding: 8px 10px; }
</style>
</head>
<body>
${html}
</body>
</html>`;
        triggerDownload(
          new Blob([fullDoc], { type: 'text/html;charset=utf-8' }),
          `${title}-${Date.now()}.html`
        );
        report(button, true, '已导出离线 HTML');
        return;
      }

      if (command === '--cgpt-upload-picgo-md') {
        button.textContent = '⏳ 上传中...';
        const { url } = await ensureChartUploadedToPicGo(target);
        await writeTextClipboard(`![](${url})`);
        button.textContent = originalText;
        report(button, true, '已传 PicGo 并复制 MD');
        return;
      }

      if (command === '--cgpt-copy-png') {
        const pngPromise = visualElementToPng(target);
        await writeImageClipboard(pngPromise);
        report(button, true, '已复制 PNG 图片');
        return;
      }

      if (command === '--cgpt-download-png') {
        const { pngBlob } = await visualElementToPng(target);
        triggerDownload(pngBlob, `chatgpt-diagram-${Date.now()}.png`);
        report(button, true, '已下载 PNG');
        return;
      }

      if (command === '--cgpt-copy-svg') {
        const svgXml =
          target.tagName === 'IMG'
            ? extractSvgSourceFromImg(target)
            : target.tagName.toLowerCase() === 'svg'
              ? serializeInlineSvg(target)
              : null;
        if (!svgXml) {
          report(button, false, '非 SVG 元素');
          return;
        }
        await writeTextClipboard(svgXml);
        report(button, true, '已复制 SVG 源码');
      }
    } catch (err) {
      button.textContent = originalText;
      console.error(`[ChatGPT SVG Rich Copy] ${command} 失败:`, err);
      report(button, false, err?.message?.slice(0, 26) || '操作失败');
    }
  }

  if ('CommandEvent' in window) {
    document.addEventListener(
      'command',
      (event) => {
        if (typeof event.command === 'string' && event.command.startsWith('--cgpt-')) {
          handleCommand(event.source, event.target, event.command);
        }
      },
      true
    );
  } else {
    document.addEventListener('click', (event) => {
      if (event.defaultPrevented) return;
      const button = event.target?.closest?.('button[command^="--cgpt-"]');
      if (!button) return;
      const target = document.getElementById(button.getAttribute('commandfor') || '');
      if (target) {
        handleCommand(button, target, button.getAttribute('command'));
      }
    });
  }

  function enhanceChart(chartEl) {
    const host = chartEl.closest('[data-d-component="card"]') || chartEl.parentElement;
    if (!host || host.dataset.cgptChartEnhanced === '1') return;

    host.dataset.cgptChartEnhanced = '1';
    host.classList.add(`${NS}-chart-host`);

    const targetId = ensureId(chartEl);
    const tools = document.createElement('div');
    tools.className = `${NS}-chart-tools`;
    tools.setAttribute('data-markdown-copy', 'exclude');

    tools.append(
      createActionButton({
        command: '--cgpt-upload-picgo-md',
        targetId,
        text: '上传 PicGo',
      }),
      createActionButton({
        command: '--cgpt-copy-png',
        targetId,
        text: '复制 PNG',
      }),
      createActionButton({
        command: '--cgpt-download-png',
        targetId,
        text: '下载 PNG',
      })
    );

    if (chartEl.tagName !== 'CANVAS') {
      tools.append(
        createActionButton({
          command: '--cgpt-copy-svg',
          targetId,
          text: '复制 SVG',
        })
      );
    }

    host.appendChild(tools);
  }

  function findAssistantMessages() {
    const candidates = [
      ...document.querySelectorAll('[data-chatgpt-assistant-response]'),
      ...document.querySelectorAll('[data-message-author-role="assistant"]'),
    ];
    return candidates.filter((el, idx, arr) => {
      if (arr.indexOf(el) !== idx) return false;
      return !candidates.some((other) => other !== el && other.contains(el));
    });
  }

  function findAllConversationTurns() {
    const raw = [
      ...document.querySelectorAll(
        '[data-chatgpt-user-message], [data-message-author-role="user"], [data-turn="user"], [data-chatgpt-assistant-response], [data-message-author-role="assistant"], [data-turn="assistant"]'
      ),
    ];

    // 兜底：部分新版 DIL 页面用户消息仅带 data-conversation-role="user" 标记
    document.querySelectorAll('[data-conversation-role="user"]').forEach((marker) => {
      const container = marker.closest('[data-turn-key]') || marker.parentElement;
      if (container && !raw.includes(container)) {
        raw.push(container);
      }
    });

    // 按 DOM 文档顺序排序并去重嵌套节点
    raw.sort((a, b) => {
      if (a === b) return 0;
      const pos = a.compareDocumentPosition(b);
      return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });

    const deduped = raw.filter((el, idx, arr) => {
      if (arr.indexOf(el) !== idx) return false;
      return !raw.some((other) => other !== el && other.contains(el));
    });

    return deduped
      .map((el) => {
        const isAssistant =
          el.matches('[data-chatgpt-assistant-response], [data-message-author-role="assistant"], [data-turn="assistant"]') ||
          Boolean(el.querySelector('[data-chatgpt-assistant-response], [data-dil-response]'));
        return { role: isAssistant ? 'assistant' : 'user', el };
      })
      .filter(({ el }) => el.innerText.trim().length > 0 || findChartsIn(el).length > 0);
  }

  function ensureFloatingToolbar() {
    const existing = document.getElementById(`${NS}-floating-bar`);
    const turns = findAllConversationTurns();
    if (turns.length === 0) {
      if (existing) existing.style.display = 'none';
      return;
    }

    if (existing) {
      existing.style.display = 'inline-flex';
      const btn = existing.querySelector('button[command="--cgpt-copy-all-md"]');
      if (btn && !btn.textContent.startsWith('⏳')) {
        const desired = `📚 复制全部对话 (${turns.length})`;
        if (btn.textContent !== desired) btn.textContent = desired;
      }
      return;
    }

    const bar = document.createElement('div');
    bar.id = `${NS}-floating-bar`;
    bar.className = `${NS}-floating`;
    bar.setAttribute('data-markdown-copy', 'exclude');

    const rootId = ensureId(document.body);
    bar.append(
      createActionButton({
        command: '--cgpt-copy-all-md',
        targetId: rootId,
        text: `📚 复制全部对话 (${turns.length})`,
        ariaLabel: '复制当前页面的全部对话为 Obsidian Markdown',
      })
    );

    document.body.appendChild(bar);
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('复制全部对话为 Obsidian Markdown', async () => {
      try {
        const { markdown, turnCount, totalUploaded } = await buildAllConversationMarkdown();
        await writeTextClipboard(markdown);
        window.alert(
          totalUploaded > 0
            ? `已复制全部 ${turnCount} 条对话（含 ${totalUploaded} 张图床图片）！`
            : `已复制全部 ${turnCount} 条对话！`
        );
      } catch (err) {
        window.alert(`复制全部对话失败：${err?.message || err}`);
      }
    });
  }

  function enhanceMessages() {
    ensureStyles();
    ensureFloatingToolbar();
    const messages = findAssistantMessages();

    for (const msg of messages) {
      const charts = findChartsIn(msg);
      charts.forEach(enhanceChart);

      if (msg.dataset.cgptRichCopyInstalled === '1') {
        const mdBtn = msg.querySelector(`.${NS}-bar button[command="--cgpt-copy-md-picgo"]`);
        if (mdBtn && !mdBtn.textContent.startsWith('⏳')) {
          const desired =
            charts.length > 0
              ? `📋 复制 Obsidian MD (PicGo 传 ${charts.length} 图)`
              : '📋 复制 Obsidian MD';
          if (mdBtn.textContent !== desired) mdBtn.textContent = desired;
        }
        continue;
      }
      if (msg.innerText.trim().length < 2 && charts.length === 0) continue;

      msg.dataset.cgptRichCopyInstalled = '1';
      const targetId = ensureId(msg);

      const bar = document.createElement('div');
      bar.className = `${NS}-bar`;
      bar.setAttribute('data-markdown-copy', 'exclude');

      bar.append(
        createActionButton({
          command: '--cgpt-copy-md-picgo',
          targetId,
          text:
            charts.length > 0
              ? `📋 复制 Obsidian MD (PicGo 传 ${charts.length} 图)`
              : '📋 复制 Obsidian MD',
        }),
        createActionButton({
          command: '--cgpt-copy-rich',
          targetId,
          text: '📑 富文本复制',
        }),
        createActionButton({
          command: '--cgpt-export-html',
          targetId,
          text: '📄 导出离线 HTML',
        })
      );

      msg.appendChild(bar);
    }
  }

  let rafPending = false;
  function scheduleEnhance() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      enhanceMessages();
    });
  }

  const observer = new MutationObserver(scheduleEnhance);
  observer.observe(document.body, { childList: true, subtree: true });
  enhanceMessages();
})();
