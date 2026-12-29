// @ts-nocheck
// faai: ИИ-чат на Cloudflare Workers. ВСЁ В ОДНОМ ФАЙЛЕ: сайт, ИИ, иконки, видео.
//
// Что сделать в Cloudflare (один раз):
// 1) Вставить этот код целиком в редактор воркера и нажать Deploy.
// 2) Settings > Bindings > Add > Workers AI, имя переменной: AI
// 3) Необязательно, для более быстрых ответов через Groq:
//    Settings > Variables and Secrets > Add > Secret, имя: GROQ_API_KEY, значение: твой ключ.
//    Если ключа нет или Groq не ответил, воркер сам использует Workers AI.
//
// Ключ хранится в настройках воркера, в коде его нет.

const TEXT_MODELS = [
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/meta/llama-3.1-8b-instruct",
];
const VISION_MODELS = [
  "@cf/meta/llama-4-scout-17b-16e-instruct",
  "@cf/google/gemma-3-12b-it",
];
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_TEXT = "llama-3.3-70b-versatile";
const GROQ_VISION = "meta-llama/llama-4-scout-17b-16e-instruct";
const MAX_HISTORY = 16;
const MAX_IMAGES = 4;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, OPTIONS",
  "access-control-allow-headers": "content-type",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "content-type": "application/json; charset=utf-8" },
  });
}

// ---------- ИИ ----------

function systemPrompt() {
  const now = new Date().toLocaleDateString("ru-RU", {
    day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Moscow",
  });
  return "Ты умный и дружелюбный ассистент faai. Сегодня " + now + ". " +
    "Отвечай на языке пользователя, понятно и по делу. " +
    "Если не знаешь ответ, так и скажи, ничего не выдумывай. " +
    "Если пользователь ссылается на фото, которого ты не видишь, " +
    "попроси отправить его ещё раз. " +
    "Для математики: решай строго по шагам, соблюдай порядок действий, " +
    "дроби и смешанные числа приводи к общему знаменателю, " +
    "в конце проверь результат и выдели ответ. " +
    "Формулы пиши в LaTeX: внутри строки между $...$, " +
    "отдельной строкой между $$...$$. " +
    "Если на фото несколько заданий, решай каждое по номеру и ничего не пропускай. " +
    "Оформляй ответ в markdown, заголовки делай короткими.";
}

function readAnswer(r) {
  if (!r) return "";
  if (typeof r === "string") return r;
  if (typeof r.response === "string") return r.response;
  const c = r.choices && r.choices[0];
  if (c && c.message && typeof c.message.content === "string") return c.message.content;
  return "";
}

function cleanMessages(raw) {
  const out = [];
  for (const m of Array.isArray(raw) ? raw : []) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    const text = typeof m.content === "string" ? m.content : "";
    const images = Array.isArray(m.images)
      ? m.images.filter((u) => typeof u === "string" && u.startsWith("data:image/")).slice(0, MAX_IMAGES)
      : [];
    if (!text && !images.length) continue;
    out.push({ role: m.role, text, images });
  }
  return out.slice(-MAX_HISTORY);
}

function toModelMessages(list) {
  return list.map((m) => {
    if (m.role === "user" && m.images.length) {
      const parts = [{ type: "text", text: m.text || "Что на фото?" }];
      for (const url of m.images) parts.push({ type: "image_url", image_url: { url } });
      return { role: "user", content: parts };
    }
    return { role: m.role, content: m.text };
  });
}

function describeError(err, hasImages) {
  const raw = String((err && err.message) || err || "");
  const low = raw.toLowerCase();
  let code = "AI error";
  for (const c of ["400", "401", "402", "403", "413", "429", "500", "502", "503", "504"]) {
    if (raw.includes(c)) { code = "AI HTTP " + c; break; }
  }
  if (low.includes("neuron") || raw.includes("4006") || low.includes("daily")) {
    return {
      text: "Дневной бесплатный лимит ИИ на сегодня закончился. Он обновится завтра. (AI limit)",
      detail: raw.slice(0, 220),
    };
  }
  if (low.includes("timeout") || low.includes("timed out")) code = "AI timeout";
  let text;
  if (hasImages) {
    text = "Не удалось обработать фото: ИИ-сервер сейчас недоступен или не принял картинку. " +
      "Попробуйте позже или отправьте вопрос текстом. (" + code + ")";
  } else if (code === "AI HTTP 429") {
    text = "Бесплатный ИИ-сервер сейчас перегружен. Попробуйте ещё раз чуть позже. (" + code + ")";
  } else {
    text = "Бесплатный ИИ-сервер сейчас не отвечает. Попробуйте ещё раз чуть позже. (" + code + ")";
  }
  return { text, detail: raw.slice(0, 220) };
}

function groqKey(env) {
  return env.GROQ_API_KEY || env.GROQ_TOKEN || env.TOKEN || "";
}

async function runGroq(env, messages, hasImages) {
  const model = hasImages
    ? env.GROQ_VISION_MODEL || GROQ_VISION
    : env.GROQ_TEXT_MODEL || GROQ_TEXT;
  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: {
      authorization: "Bearer " + groqKey(env),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: 2048,
      temperature: hasImages ? 0.2 : 0.3,
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error("Groq HTTP " + res.status + " " + t.slice(0, 160));
  }
  const data = await res.json();
  return readAnswer(data);
}

async function runWorkersAI(env, model, messages, hasImages) {
  const input = {
    messages,
    max_tokens: 2048,
    temperature: hasImages ? 0.2 : 0.3,
  };
  try {
    return await env.AI.run(model, input);
  } catch (e) {
    // некоторым моделям нужно один раз принять лицензию
    if (String((e && e.message) || e).toLowerCase().includes("agree")) {
      await env.AI.run(model, { prompt: "agree" }).catch(() => null);
      return await env.AI.run(model, input);
    }
    throw e;
  }
}

async function handleChat(request, env) {
  const body = await request.json().catch(() => ({}));
  const list = cleanMessages(body.messages);
  if (!list.length || list[list.length - 1].role !== "user") {
    return json({ error: "Пустой запрос." }, 400);
  }
  const hasImages = list.some((m) => m.images.length > 0);
  const messages = [
    { role: "system", content: systemPrompt() },
    ...toModelMessages(list),
  ];

  let lastError = null;

  if (groqKey(env)) {
    try {
      const answer = (await runGroq(env, messages, hasImages)).trim();
      if (answer) return json({ answer, model: "groq" });
      lastError = new Error("empty answer");
    } catch (e) {
      lastError = e;
    }
  }

  for (const model of hasImages ? VISION_MODELS : TEXT_MODELS) {
    try {
      const result = await runWorkersAI(env, model, messages, hasImages);
      const answer = readAnswer(result).trim();
      if (answer) return json({ answer, model });
      lastError = new Error("empty answer");
    } catch (e) {
      lastError = e;
    }
  }

  const d = describeError(lastError, hasImages);
  return json({ error: d.text, detail: d.detail }, 502);
}

// ---------- сайт: файлы, картинки, видео ----------

const BYTES_CACHE = {};
function bytesOf(name, b64) {
  if (!BYTES_CACHE[name]) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    BYTES_CACHE[name] = out;
  }
  return BYTES_CACHE[name];
}

function textRes(body, type, cache) {
  return new Response(body, { headers: { "content-type": type, "cache-control": cache } });
}

function binRes(data, type) {
  return new Response(data, {
    headers: { "content-type": type, "cache-control": "public, max-age=86400" },
  });
}

// видео отдаём с поддержкой Range, как любят браузеры
function rangeRes(request, data, type) {
  const total = data.length;
  const base = { "content-type": type, "accept-ranges": "bytes", "cache-control": "public, max-age=86400" };
  const h = request.headers.get("range");
  if (h && h.startsWith("bytes=")) {
    const parts = h.slice(6).split("-");
    let start;
    let end;
    if (parts[0] === "") {
      start = Math.max(0, total - Number(parts[1]));
      end = total - 1;
    } else {
      start = Number(parts[0]);
      end = parts[1] ? Number(parts[1]) : total - 1;
    }
    end = Math.min(end, total - 1);
    if (!(start >= 0) || !(end >= start)) {
      return new Response(null, { status: 416, headers: { "content-range": "bytes */" + total } });
    }
    return new Response(data.slice(start, end + 1), {
      status: 206,
      headers: {
        ...base,
        "content-range": "bytes " + start + "-" + end + "/" + total,
        "content-length": String(end - start + 1),
      },
    });
  }
  return new Response(data, { headers: { ...base, "content-length": String(total) } });
}

function staticRoute(path, request) {
  switch (path) {
    case "/app.js":
      return textRes(APP_JS, "application/javascript; charset=utf-8", "no-cache");
    case "/style.css":
      return textRes(STYLE_CSS, "text/css; charset=utf-8", "no-cache");
    case "/sw.js":
      return new Response(SW_JS, {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-cache",
          "service-worker-allowed": "/",
        },
      });
    case "/manifest.webmanifest":
      return textRes(JSON.stringify(MANIFEST), "application/manifest+json; charset=utf-8", "no-cache");
    case "/avatar.webp":
      return binRes(bytesOf("avatar", AVATAR_B64), "image/webp");
    case "/icon-192.png":
      return binRes(bytesOf("i192", ICON192_B64), "image/png");
    case "/icon-512.png":
      return binRes(bytesOf("i512", ICON512_B64), "image/png");
    case "/intro.mp4":
      return rangeRes(request, bytesOf("intro", INTRO_B64), "video/mp4");
    default:
      return null;
  }
}

// ---------- библиотеки для формул и разметки: воркер сам скачивает и отдаёт ----------

const LIB_TYPES = {
  js: "application/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
};
const SAFE_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-/";

function safeLibPath(rest) {
  if (!rest || rest.includes("..") || rest.startsWith("/")) return false;
  for (const ch of rest) if (!SAFE_CHARS.includes(ch)) return false;
  return Boolean(LIB_TYPES[rest.split(".").pop()]);
}

function libUpstreams(path) {
  if (path === "/lib/marked.js") {
    return [
      "https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js",
      "https://cdnjs.cloudflare.com/ajax/libs/marked/12.0.2/marked.min.js",
    ];
  }
  if (path === "/lib/purify.js") {
    return [
      "https://cdn.jsdelivr.net/npm/dompurify@3.1.6/dist/purify.min.js",
      "https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.1.6/purify.min.js",
    ];
  }
  if (path.startsWith("/lib/katex/")) {
    const rest = path.slice("/lib/katex/".length);
    if (!safeLibPath(rest)) return [];
    return [
      "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/" + rest,
      "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/" + rest,
    ];
  }
  return [];
}

async function libProxy(path) {
  const urls = libUpstreams(path);
  const ext = path.split(".").pop();
  for (const u of urls) {
    try {
      const r = await fetch(u, { cf: { cacheTtl: 604800, cacheEverything: true } });
      if (r.ok) {
        return new Response(r.body, {
          headers: {
            "content-type": LIB_TYPES[ext] || "application/octet-stream",
            "cache-control": "public, max-age=604800",
          },
        });
      }
    } catch (e) {
      // пробуем следующий источник
    }
  }
  return new Response("lib unavailable", { status: 502 });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method === "POST") return handleChat(request, env);
    const path = new URL(request.url).pathname;
    if (path.startsWith("/lib/")) return libProxy(path);
    const r = staticRoute(path, request);
    if (r) return r;
    return textRes(INDEX_HTML, "text/html; charset=utf-8", "no-cache");
  },
};

// ---------- ниже сайт и данные (длинные блоки) ----------

const INDEX_HTML = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<title>faai</title>
<meta name="theme-color" content="#121212">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="faai">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="manifest.webmanifest">
<link rel="icon" type="image/png" href="icon-192.png">
<link rel="apple-touch-icon" href="icon-192.png">
<link rel="stylesheet" href="lib/katex/katex.min.css">
<link rel="stylesheet" href="style.css">
</head>
<body>

<div id="splash">
  <video id="introVideo" muted playsinline preload="auto">
    <source src="intro.mp4" type="video/mp4">
  </video>
</div>

<div id="app">
  <header id="top">
    <button id="menuBtn" class="round" type="button" aria-label="Меню">
      <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M4 8h16M4 16h9"/></svg>
    </button>
    <div class="pill">
      <button id="newBtn" type="button" aria-label="Новый чат">
        <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5"/><path d="M18.4 2.6a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4z"/></svg>
      </button>
      <button id="moreBtn" type="button" aria-label="Ещё">
        <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>
      </button>
    </div>
  </header>

  <main id="chat">
    <div id="empty">
      <img src="avatar.webp" alt="faai" class="big-av">
      <h1>Чем помочь?</h1>
      <p>Спроси что угодно или пришли фото задачи</p>
      <div class="chips">
        <button type="button" data-chip="photo">📷 Реши по фото</button>
        <button type="button" data-chip="Объясни простыми словами: ">💡 Объясни тему</button>
        <button type="button" data-chip="Напиши текст: ">✍️ Напиши текст</button>
      </div>
    </div>
    <div id="list"></div>
  </main>

  <footer id="composer">
    <div id="plusMenu" class="popup" hidden>
      <button type="button" id="pickGallery">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="1.8"/><path d="m21 15-4.5-4.5L6 21"/></svg>
        Фото из галереи
      </button>
      <button type="button" id="pickCamera">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/></svg>
        Сделать снимок
      </button>
    </div>
    <div class="box">
      <div id="thumbs"></div>
      <div class="row">
        <button id="plusBtn" type="button" aria-label="Прикрепить фото">
          <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 4v16M4 12h16"/></svg>
        </button>
        <textarea id="input" rows="1" placeholder="Спросить faai" autocomplete="off" enterkeyhint="send"></textarea>
        <button id="sendBtn" type="button" aria-label="Отправить" class="dim">
          <svg class="i-send" viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>
          <svg class="i-stop" viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>
        </button>
      </div>
    </div>
  </footer>

  <div id="scrim" hidden></div>
  <aside id="drawer" aria-hidden="true">
    <div class="d-head">
      <img src="avatar.webp" alt="" class="d-av">
      <div><div class="d-name">faai</div><div class="d-sub">building on Cloudflare</div></div>
    </div>
    <button id="drawerNew" type="button" class="d-new">+ Новый чат</button>
    <div class="d-title">Чаты</div>
    <div id="chatList"></div>
  </aside>

  <div id="moreMenu" class="popup right" hidden>
    <button type="button" data-act="clear">Очистить этот чат</button>
    <button type="button" data-act="wipe">Удалить все чаты</button>
    <button type="button" data-act="install" id="installItem" hidden>Установить приложение</button>
  </div>
  <div id="toast" hidden></div>
</div>

<input id="fileGallery" type="file" accept="image/*" multiple hidden>
<input id="fileCamera" type="file" accept="image/*" capture="environment" hidden>

<script src="lib/marked.js"></script>
<script src="lib/purify.js"></script>
<script src="lib/katex/katex.min.js"></script>
<script src="app.js"></script>
</body>
</html>
`;

const STYLE_CSS = `:root{
  --bg:#121212; --panel:#262628; --bubble:#2a2a2c; --text:#ececec; --muted:#8a8a90;
  --accent:#2f6df6; --line:#333336; --splash:#19191b;
}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{height:100%;margin:0;background:var(--bg);color:var(--text);
  font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
  overscroll-behavior:none}
button{font:inherit;color:inherit;border:0;background:none;cursor:pointer;padding:0}
[hidden]{display:none!important}

/* ---------- splash ---------- */
#splash{position:fixed;inset:0;z-index:100;background:var(--splash);display:flex;
  align-items:center;justify-content:center;transition:opacity .55s ease}
#splash.hide{opacity:0;pointer-events:none}
#splash video{width:100%;height:100%;object-fit:contain;background:var(--splash)}

/* ---------- layout ---------- */
#app{height:100dvh;display:flex;flex-direction:column;position:relative;overflow:hidden}
#top{display:flex;justify-content:space-between;align-items:center;flex-shrink:0;
  padding:calc(env(safe-area-inset-top) + 12px) 16px 8px}
.round{width:52px;height:52px;border-radius:50%;background:var(--bubble);display:flex;
  align-items:center;justify-content:center}
.pill{height:52px;border-radius:26px;background:var(--bubble);display:flex;align-items:center;padding:0 6px}
.pill button{width:50px;height:50px;display:flex;align-items:center;justify-content:center;border-radius:50%}
.round:active,.pill button:active{background:#38383b}

#chat{position:relative;flex:1;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;scroll-behavior:smooth}
#list{max-width:780px;margin:0 auto;padding:6px 18px 28px}

/* ---------- empty state ---------- */
#empty{max-width:520px;margin:0 auto;padding:7vh 24px 0;display:flex;flex-direction:column;
  align-items:center;text-align:center}
.big-av{width:92px;height:92px;border-radius:50%;object-fit:cover;border:1px solid var(--line)}
#empty h1{font-size:28px;margin:22px 0 6px}
#empty p{margin:0;color:var(--muted);font-size:16px}
.chips{display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin-top:26px}
.chips button{background:var(--bubble);border-radius:22px;padding:12px 18px;font-size:15.5px}
.chips button:active{background:#38383b}

/* ---------- messages ---------- */
.msg{margin:16px 0;display:flex}
.msg.user{justify-content:flex-end}
.bubble{max-width:84%;background:var(--bubble);border-radius:22px 22px 6px 22px;padding:12px 17px;
  font-size:17px;line-height:1.45;white-space:pre-wrap;word-break:break-word}
.bubble .imgs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px}
.bubble .imgs img{max-width:100%;max-height:260px;border-radius:14px;display:block;object-fit:cover}
.bubble .chip{color:#b9b9bf;font-size:16px}
.msg.ai{gap:12px;align-items:flex-start}
.av{width:30px;height:30px;border-radius:50%;flex-shrink:0;margin-top:2px;object-fit:cover;border:1px solid var(--line)}
.col{flex:1;min-width:0}
.body{font-size:17.5px;line-height:1.6;word-break:break-word}
.acts{margin-top:6px;display:flex;gap:4px}
.acts button{color:var(--muted);padding:6px;border-radius:10px;display:flex;align-items:center;gap:6px;font-size:14px}
.acts button:active{background:var(--bubble)}

.md>*:first-child{margin-top:0}.md>*:last-child{margin-bottom:0}
.md h1,.md h2,.md h3,.md h4{margin:18px 0 8px;line-height:1.3}
.md h1{font-size:22px}.md h2{font-size:20px}.md h3{font-size:18.5px}.md h4{font-size:17.5px}
.md p{margin:10px 0}
.md ul,.md ol{margin:10px 0;padding-left:24px}
.md li{margin:5px 0}
.md strong{color:#fff}
.md code{background:#1f1f22;padding:2px 6px;border-radius:6px;font-size:15px;font-family:ui-monospace,Menlo,Consolas,monospace}
.md pre{background:#1b1b1e;padding:14px;border-radius:14px;overflow-x:auto;margin:12px 0}
.md pre code{padding:0;background:none}
.md hr{border:0;border-top:1px solid var(--line);margin:16px 0}
.md blockquote{margin:10px 0;padding-left:14px;border-left:3px solid #44444a;color:#c9c9ce}
.md table{border-collapse:collapse;display:block;overflow-x:auto;margin:12px 0}
.md td,.md th{border:1px solid var(--line);padding:7px 12px}
.md a{color:#7aa7ff}
.katex{font-size:1.06em}
.katex-display{overflow-x:auto;overflow-y:hidden;padding:6px 0;margin:10px 0}

.typing{display:flex;gap:6px;padding:12px 0}
.typing i{width:9px;height:9px;border-radius:50%;background:#8a8a90;animation:blink 1.2s infinite ease-in-out}
.typing i:nth-child(2){animation-delay:.18s}.typing i:nth-child(3){animation-delay:.36s}
@keyframes blink{0%,80%,100%{opacity:.25;transform:scale(.85)}40%{opacity:1;transform:scale(1)}}

.err .body{color:#ffb4a9}
.err .detail{margin-top:8px;color:#6f6f75;font-size:12.5px;font-family:ui-monospace,Menlo,Consolas,monospace;word-break:break-all}
.retry{margin-top:12px;background:var(--bubble);border-radius:18px;padding:10px 18px;font-size:15px}
.retry:active{background:#38383b}

/* ---------- composer ---------- */
#composer{flex-shrink:0;position:relative;padding:6px 12px calc(env(safe-area-inset-bottom) + 12px)}
.box{max-width:780px;margin:0 auto;background:var(--panel);border-radius:32px;padding:6px 8px}
.row{display:flex;align-items:flex-end;gap:4px}
#plusBtn{width:48px;height:52px;display:flex;align-items:center;justify-content:center;color:#e6e6ea;flex-shrink:0}
#input{flex:1;min-width:0;background:none;border:0;outline:0;resize:none;color:#fff;font:inherit;
  font-size:18px;line-height:1.35;padding:13px 4px;max-height:160px}
#input::placeholder{color:#85858b;font-weight:600}
#sendBtn{width:52px;height:52px;border-radius:50%;background:var(--accent);color:#fff;flex-shrink:0;
  display:flex;align-items:center;justify-content:center;transition:opacity .15s,transform .15s}
#sendBtn.dim{opacity:.45}
#sendBtn:active{transform:scale(.94)}
#sendBtn .i-stop{display:none}
#sendBtn.stop .i-stop{display:block}#sendBtn.stop .i-send{display:none}#sendBtn.stop{opacity:1}

#thumbs{display:flex;gap:8px;overflow-x:auto;padding:6px 6px 4px}
#thumbs:empty{display:none}
.th{position:relative;flex-shrink:0}
.th img{width:68px;height:68px;border-radius:14px;object-fit:cover;display:block}
.th button{position:absolute;top:-6px;right:-6px;width:24px;height:24px;border-radius:50%;
  background:#555;color:#fff;font-size:15px;line-height:24px;text-align:center}

/* ---------- popups, drawer, toast ---------- */
.popup{position:absolute;z-index:30;background:#2c2c2f;border-radius:20px;padding:6px;min-width:220px;
  box-shadow:0 8px 30px rgba(0,0,0,.5)}
#plusMenu{left:14px;bottom:calc(env(safe-area-inset-bottom) + 84px)}
.popup.right{right:16px;top:calc(env(safe-area-inset-top) + 70px)}
.popup button{display:flex;align-items:center;gap:12px;width:100%;text-align:left;padding:13px 16px;
  border-radius:14px;font-size:16.5px}
.popup button:active{background:#3a3a3e}

#scrim{position:absolute;inset:0;background:rgba(0,0,0,.55);z-index:40}
#drawer{position:absolute;left:0;top:0;bottom:0;width:min(86vw,340px);background:#1a1a1c;z-index:50;
  transform:translateX(-102%);transition:transform .25s ease;display:flex;flex-direction:column;
  padding:calc(env(safe-area-inset-top) + 18px) 14px 14px}
#drawer.open{transform:none}
.d-head{display:flex;align-items:center;gap:12px;padding:4px 6px 16px}
.d-av{width:46px;height:46px;border-radius:50%;object-fit:cover;border:1px solid var(--line)}
.d-name{font-size:20px;font-weight:700}.d-sub{color:var(--muted);font-size:13px;margin-top:2px}
.d-new{background:var(--accent);border-radius:18px;padding:14px;font-size:16.5px;font-weight:600;margin:4px 0 14px}
.d-title{color:var(--muted);font-size:13px;padding:6px 8px;text-transform:uppercase;letter-spacing:.06em}
#chatList{flex:1;overflow-y:auto}
.ci{display:flex;align-items:center;border-radius:14px}
.ci.active{background:var(--bubble)}
.ci .t{flex:1;min-width:0;padding:13px 10px;text-align:left;font-size:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ci .x{color:var(--muted);width:42px;height:42px;font-size:20px;flex-shrink:0}
.ci-empty{color:var(--muted);padding:12px 10px;font-size:15px}

#toast{position:absolute;left:50%;bottom:calc(env(safe-area-inset-bottom) + 110px);transform:translateX(-50%);
  background:#3a3a3e;color:#fff;padding:11px 18px;border-radius:16px;font-size:15px;z-index:60;
  max-width:88vw;text-align:center}
`;

const APP_JS = `(function () {
  "use strict";

  var $ = function (s) { return document.querySelector(s); };
  var BS = String.fromCharCode(92), DL = String.fromCharCode(36), NL = String.fromCharCode(10);

  /* ---------- хранилище ---------- */
  var store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
    del: function (k) { try { localStorage.removeItem(k); } catch (e) {} }
  };
  function sget(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } }
  function sset(k, v) { try { sessionStorage.setItem(k, v); } catch (e) {} }

  function apiUrl() { return "/"; }

  var chats = [];
  try { chats = JSON.parse(store.get("faai_chats") || "[]"); } catch (e) { chats = []; }
  if (!Array.isArray(chats)) chats = [];
  var cur = null, pending = [], busy = false, ctrl = null, deferredInstall = null;

  function saveChats() {
    chats.sort(function (a, b) { return b.ts - a.ts; });
    if (chats.length > 40) chats.length = 40;
    store.set("faai_chats", JSON.stringify(chats, function (k, v) { return k === "imgs" ? undefined : v; }));
  }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  /* ---------- элементы ---------- */
  var chatEl = $("#chat"), listEl = $("#list"), emptyEl = $("#empty"), inputEl = $("#input"),
      sendBtn = $("#sendBtn"), thumbsEl = $("#thumbs"), drawer = $("#drawer"), scrim = $("#scrim"),
      chatList = $("#chatList"), plusMenu = $("#plusMenu"), moreMenu = $("#moreBtn") && $("#moreMenu"),
      toastEl = $("#toast"), fileGallery = $("#fileGallery"), fileCamera = $("#fileCamera");

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function esc(s) { return String(s).split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;"); }

  var toastTimer = null;
  function toast(t) {
    toastEl.textContent = t; toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 2200);
  }

  /* ---------- markdown + формулы ---------- */
  function findEnd(t, mark, from, sameLine) {
    var j = t.indexOf(mark, from);
    if (j < 0) return -1;
    if (sameLine) { var nl = t.indexOf(NL, from); if (nl >= 0 && nl < j) return -1; }
    return j;
  }
  function extractMath(t, math) {
    var out = "", i = 0, j;
    function put(src, d) { math.push({ m: src, d: d }); out += "@@M" + (math.length - 1) + "@@"; }
    while (i < t.length) {
      var two = t.substr(i, 2);
      if (two === DL + DL) { j = findEnd(t, DL + DL, i + 2, false); if (j > 0) { put(t.slice(i + 2, j), true); i = j + 2; continue; } }
      if (two === BS + "[") { j = findEnd(t, BS + "]", i + 2, false); if (j > 0) { put(t.slice(i + 2, j), true); i = j + 2; continue; } }
      if (two === BS + "(") { j = findEnd(t, BS + ")", i + 2, false); if (j > 0) { put(t.slice(i + 2, j), false); i = j + 2; continue; } }
      if (t.charAt(i) === DL) { j = findEnd(t, DL, i + 1, true); if (j > 0) { put(t.slice(i + 1, j), false); i = j + 1; continue; } }
      out += t.charAt(i); i++;
    }
    return out;
  }
  if (window.DOMPurify) {
    DOMPurify.addHook("afterSanitizeAttributes", function (n) {
      if (n.tagName === "A") { n.setAttribute("target", "_blank"); n.setAttribute("rel", "noopener noreferrer"); }
    });
  }
  function renderMd(t) {
    if (!window.marked || !window.DOMPurify) throw new Error("no libs");
    var math = [];
    t = extractMath(t, math);
    var h = DOMPurify.sanitize(marked.parse(t, { breaks: true }));
    return h.replace(/@@M([0-9]+)@@/g, function (_, i) {
      var o = math[+i];
      if (!window.katex) return esc(o.m);
      try { return katex.renderToString(o.m, { displayMode: o.d, throwOnError: false }); }
      catch (e) { return esc(o.m); }
    });
  }
  function setMd(node, t) {
    try { node.innerHTML = renderMd(t); } catch (e) { node.textContent = t; }
  }

  /* ---------- сообщения ---------- */
  function userEl(m) {
    var wrap = el("div", "msg user"), b = el("div", "bubble");
    if (m.imgs && m.imgs.length) {
      var g = el("div", "imgs");
      m.imgs.forEach(function (src) { var im = new Image(); im.src = src; im.alt = ""; g.appendChild(im); });
      b.appendChild(g);
    } else if (m.nimg) {
      b.appendChild(el("div", "chip", "📷 Фото" + (m.nimg > 1 ? " × " + m.nimg : "")));
    }
    if (m.content) b.appendChild(el("div", "txt", m.content));
    wrap.appendChild(b);
    return wrap;
  }

  function avatar() { var a = new Image(); a.className = "av"; a.src = "avatar.webp"; a.alt = ""; return a; }

  function copyText(t) {
    function fallback() {
      var ta = el("textarea"); ta.value = t; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); toast("Скопировано"); } catch (e) { toast("Не удалось скопировать"); }
      ta.remove();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(t).then(function () { toast("Скопировано"); }, fallback);
    } else fallback();
  }

  function aiEl(text) {
    var wrap = el("div", "msg ai"), col = el("div", "col"), body = el("div", "body md");
    setMd(body, text);
    col.appendChild(body);
    var acts = el("div", "acts"), cp = el("button");
    cp.type = "button";
    cp.setAttribute("aria-label", "Копировать");
    cp.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>Копировать';
    cp.onclick = function () { copyText(text); };
    acts.appendChild(cp);
    col.appendChild(acts);
    wrap.appendChild(avatar()); wrap.appendChild(col);
    return wrap;
  }

  function typingEl() {
    var wrap = el("div", "msg ai"), col = el("div", "col"), t = el("div", "typing");
    t.innerHTML = "<i></i><i></i><i></i>";
    col.appendChild(t); wrap.appendChild(avatar()); wrap.appendChild(col);
    return wrap;
  }

  function errEl(r) {
    var wrap = el("div", "msg ai err"), col = el("div", "col"), body = el("div", "body", r.text);
    col.appendChild(body);
    if (r.detail) col.appendChild(el("div", "detail", r.detail));
    if (!r.stopped) {
      var rb = el("button", "retry", "Повторить");
      rb.type = "button";
      rb.onclick = function () { if (!busy) { wrap.remove(); generate(); } };
      col.appendChild(rb);
    }
    wrap.appendChild(avatar()); wrap.appendChild(col);
    return wrap;
  }

  function scrollEnd() { chatEl.scrollTop = chatEl.scrollHeight; }

  function renderChat() {
    listEl.innerHTML = "";
    var has = cur && cur.msgs.length > 0;
    emptyEl.hidden = !!has;
    if (has) {
      cur.msgs.forEach(function (m) { listEl.appendChild(m.role === "user" ? userEl(m) : aiEl(m.content)); });
    }
    chatEl.style.scrollBehavior = "auto"; scrollEnd(); chatEl.style.scrollBehavior = "";
    renderDrawer();
  }

  /* ---------- боковое меню с чатами ---------- */
  function renderDrawer() {
    chatList.innerHTML = "";
    if (!chats.length) { chatList.appendChild(el("div", "ci-empty", "Пока пусто")); return; }
    chats.forEach(function (c) {
      var row = el("div", "ci" + (cur && cur.id === c.id ? " active" : ""));
      var t = el("button", "t", c.title || "Новый чат"); t.type = "button";
      t.onclick = function () { openChat(c.id); };
      var x = el("button", "x", "✕"); x.type = "button"; x.setAttribute("aria-label", "Удалить чат");
      x.onclick = function () { deleteChat(c.id); };
      row.appendChild(t); row.appendChild(x); chatList.appendChild(row);
    });
  }
  function openDrawer() { drawer.classList.add("open"); drawer.setAttribute("aria-hidden", "false"); scrim.hidden = false; renderDrawer(); }
  function closeDrawer() { drawer.classList.remove("open"); drawer.setAttribute("aria-hidden", "true"); scrim.hidden = true; }

  function openChat(id) {
    if (busy) { toast("Дождитесь ответа"); return; }
    var c = chats.filter(function (x) { return x.id === id; })[0];
    if (!c) return;
    cur = c; renderChat(); closeDrawer();
  }
  function deleteChat(id) {
    chats = chats.filter(function (x) { return x.id !== id; });
    if (cur && cur.id === id) { cur = null; renderChat(); }
    saveChats(); renderDrawer();
  }
  function newChat() {
    if (busy) { toast("Дождитесь ответа"); return; }
    cur = null; pending = []; renderThumbs(); renderChat(); closeDrawer(); inputEl.focus();
  }

  /* ---------- фото ---------- */
  function compress(file) {
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(file), im = new Image();
      im.onload = function () {
        var w = im.naturalWidth, h = im.naturalHeight, s = Math.min(1, 1280 / Math.max(w, h));
        var c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
        var x = c.getContext("2d");
        x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
        x.drawImage(im, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        res(c.toDataURL("image/jpeg", 0.82));
      };
      im.onerror = function () { URL.revokeObjectURL(url); rej(new Error("decode")); };
      im.src = url;
    });
  }
  function addFiles(files) {
    var arr = Array.prototype.slice.call(files || []);
    arr.reduce(function (p, f) {
      return p.then(function () {
        if (pending.length >= 4) { toast("Можно прикрепить до 4 фото"); return; }
        return compress(f).then(function (d) { pending.push(d); renderThumbs(); },
          function () { toast("Не удалось прочитать фото"); });
      });
    }, Promise.resolve());
  }
  function renderThumbs() {
    thumbsEl.innerHTML = "";
    pending.forEach(function (src, i) {
      var t = el("div", "th"), im = new Image(); im.src = src; im.alt = "";
      var x = el("button", null, "×"); x.type = "button"; x.setAttribute("aria-label", "Убрать фото");
      x.onclick = function () { pending.splice(i, 1); renderThumbs(); };
      t.appendChild(im); t.appendChild(x); thumbsEl.appendChild(t);
    });
    updateSend();
  }

  /* ---------- отправка ---------- */
  function updateSend() {
    var has = inputEl.value.trim().length > 0 || pending.length > 0;
    sendBtn.classList.toggle("stop", busy);
    sendBtn.classList.toggle("dim", !busy && !has);
    sendBtn.setAttribute("aria-label", busy ? "Остановить" : "Отправить");
  }

  function buildPayload() {
    var msgs = cur.msgs.filter(function (m) { return m.role === "user" || m.role === "assistant"; });
    var last = -1;
    msgs.forEach(function (m, i) { if (m.role === "user" && m.imgs && m.imgs.length) last = i; });
    var recent = last >= 0 && (msgs.length - 1 - last) <= 4;
    return msgs.map(function (m, i) {
      var o = { role: m.role, content: m.content };
      if (recent && i === last) o.images = m.imgs;
      return o;
    });
  }

  function send() {
    if (busy) return;
    var text = inputEl.value.trim(), imgs = pending.slice();
    if (!text && !imgs.length) return;
    if (!text) text = "Что на фото? Если там задание, реши его.";
    if (!cur) {
      cur = { id: uid(), title: "", ts: Date.now(), msgs: [] };
      chats.unshift(cur);
    }
    if (!cur.title) cur.title = (text.length > 42 ? text.slice(0, 42) + "…" : text);
    var m = { role: "user", content: text };
    if (imgs.length) { m.imgs = imgs; m.nimg = imgs.length; }
    cur.msgs.push(m); cur.ts = Date.now(); saveChats();
    emptyEl.hidden = true;
    listEl.appendChild(userEl(m));
    inputEl.value = ""; autosize(); pending = []; renderThumbs();
    scrollEnd(); renderDrawer();
    generate();
  }

  function generate() {
    busy = true; updateSend();
    var typing = typingEl(); listEl.appendChild(typing); scrollEnd();
    ctrl = new AbortController();
    var c = ctrl, timer = setTimeout(function () { c.abort("timeout"); }, 120000);
    var out;
    fetch(apiUrl(), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: buildPayload() }), signal: c.signal
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        if (data && data.answer) return { ok: true, text: data.answer };
        return {
          ok: false,
          text: (data && data.error) || ("Бесплатный ИИ-сервер сейчас не отвечает. Попробуйте ещё раз чуть позже. (HTTP " + res.status + ")"),
          detail: data && data.detail
        };
      });
    }).catch(function () {
      if (c.signal.aborted && c.signal.reason !== "timeout") return { ok: false, stopped: true, text: "Остановлено." };
      if (c.signal.aborted) return { ok: false, text: "ИИ слишком долго отвечает. Попробуйте ещё раз. (timeout)" };
      return { ok: false, text: "Нет связи с сервером. Проверьте интернет и попробуйте ещё раз. (network)" };
    }).then(function (r) {
      clearTimeout(timer); out = r;
      typing.remove(); busy = false; ctrl = null; updateSend();
      if (r.ok) {
        cur.msgs.push({ role: "assistant", content: r.text }); cur.ts = Date.now(); saveChats();
        var node = aiEl(r.text); listEl.appendChild(node);
        chatEl.scrollTo({ top: Math.max(0, node.offsetTop - 12), behavior: "smooth" });
        renderDrawer();
      } else {
        listEl.appendChild(errEl(r)); scrollEnd();
      }
    });
  }

  function autosize() {
    inputEl.style.height = "auto";
    inputEl.style.height = Math.min(inputEl.scrollHeight, 160) + "px";
    updateSend();
  }

  /* ---------- меню ---------- */
  function hidePopups() { plusMenu.hidden = true; moreMenu.hidden = true; }
  document.addEventListener("click", function (e) {
    if (!e.target.closest("#plusMenu, #plusBtn, #moreMenu, #moreBtn")) hidePopups();
  });

  $("#plusBtn").onclick = function () { var show = plusMenu.hidden; hidePopups(); plusMenu.hidden = !show; };
  $("#pickGallery").onclick = function () { hidePopups(); fileGallery.click(); };
  $("#pickCamera").onclick = function () { hidePopups(); fileCamera.click(); };
  fileGallery.onchange = function () { addFiles(fileGallery.files); fileGallery.value = ""; };
  fileCamera.onchange = function () { addFiles(fileCamera.files); fileCamera.value = ""; };

  $("#menuBtn").onclick = function () { hidePopups(); openDrawer(); };
  scrim.onclick = closeDrawer;
  $("#newBtn").onclick = newChat;
  $("#drawerNew").onclick = newChat;
  $("#moreBtn").onclick = function () { var show = moreMenu.hidden; hidePopups(); moreMenu.hidden = !show; };

  moreMenu.addEventListener("click", function (e) {
    var b = e.target.closest("button"); if (!b) return;
    var act = b.getAttribute("data-act"); hidePopups();
    if (act === "clear") {
      if (cur) { cur.msgs = []; deleteChat(cur.id); toast("Чат очищен"); }
    } else if (act === "wipe") {
      if (confirm("Удалить все чаты?")) { chats = []; cur = null; saveChats(); renderChat(); toast("Все чаты удалены"); }
    } else if (act === "install" && deferredInstall) {
      deferredInstall.prompt(); deferredInstall = null; $("#installItem").hidden = true;
    }
  });

  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault(); deferredInstall = e; $("#installItem").hidden = false;
  });
  window.addEventListener("appinstalled", function () { $("#installItem").hidden = true; toast("Приложение установлено"); });

  Array.prototype.forEach.call(document.querySelectorAll("[data-chip]"), function (b) {
    b.onclick = function () {
      var v = b.getAttribute("data-chip");
      if (v === "photo") { fileGallery.click(); return; }
      inputEl.value = v; autosize(); inputEl.focus();
    };
  });

  sendBtn.onclick = function () { if (busy) { if (ctrl) ctrl.abort("user"); } else send(); };
  inputEl.addEventListener("input", autosize);
  inputEl.addEventListener("keydown", function (e) {
    var desktop = window.matchMedia && window.matchMedia("(pointer:fine)").matches;
    if (e.key === "Enter" && !e.shiftKey && desktop) { e.preventDefault(); send(); }
  });

  /* ---------- заставка с видео ---------- */
  var splash = $("#splash"), vid = $("#introVideo");
  function hideSplash() {
    if (!splash || splash.classList.contains("hide")) return;
    splash.classList.add("hide");
    setTimeout(function () { if (splash) { splash.remove(); splash = null; } }, 700);
  }
  if (sget("faai_seen")) {
    splash.remove(); splash = null;
  } else {
    sset("faai_seen", "1");
    vid.addEventListener("ended", function () { setTimeout(hideSplash, 650); });
    vid.addEventListener("error", function () { setTimeout(hideSplash, 800); });
    var p = vid.play();
    if (p && p.catch) p.catch(function () { setTimeout(hideSplash, 1200); });
    setTimeout(hideSplash, 4500);
    splash.addEventListener("click", hideSplash);
  }

  /* ---------- служебное ---------- */
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", function () { navigator.serviceWorker.register("sw.js").catch(function () {}); });
  }

  if (chats.length && chats[0].msgs && chats[0].msgs.length) { cur = chats[0]; }
  renderChat(); autosize();
  window.faai = { debug: function () { return { chats: chats.length, cur: !!cur, api: apiUrl() }; } };
})();
`;

const SW_JS = `// faai service worker: сеть в приоритете, при отсутствии интернета берём копию из кэша
var CACHE = "faai-v2";
var SHELL = [
  "./", "app.js", "style.css", "manifest.webmanifest", "avatar.webp", "icon-192.png",
  "lib/marked.js", "lib/purify.js", "lib/katex/katex.min.js", "lib/katex/katex.min.css"
];

self.addEventListener("install", function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (c) {
      return Promise.all(SHELL.map(function (u) { return c.add(u).catch(function () {}); }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.headers.has("range")) return;
  e.respondWith(
    fetch(req).then(function (res) {
      if (res && res.status === 200) {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(req, copy); });
      }
      return res;
    }).catch(function () {
      return caches.match(req).then(function (hit) {
        return hit || (req.mode === "navigate" ? caches.match("./") : Response.error());
      });
    })
  );
});
`;

const MANIFEST = {
  "id": "./",
  "name": "faai",
  "short_name": "faai",
  "description": "faai - ИИ-ассистент: отвечает на вопросы и разбирает фото",
  "lang": "ru",
  "start_url": "./",
  "scope": "./",
  "display": "standalone",
  "orientation": "portrait",
  "background_color": "#19191b",
  "theme_color": "#121212",
  "icons": [
    {
      "src": "icon-192.png",
      "sizes": "192x192",
      "type": "image/png",
      "purpose": "any"
    },
    {
      "src": "icon-512.png",
      "sizes": "512x512",
      "type": "image/png",
      "purpose": "any maskable"
    }
  ]
};

// ---------- картинки и видео (base64, строки по 76 символов) ----------
const AVATAR_B64 = [
  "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",
  "12i/xt5EQmduoefuycB3xAAAAA==",
].join("");

const ICON192_B64 = [
  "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",
  "rkJggg==",
].join("");

const ICON512_B64 = [
  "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",
].join("");

const INTRO_B64 = [
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAOzbW9vdgAAAGxtdmhkAAAAAAAAAAAA",
  "AAAAAAAD6AAABYkAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAA",
  "AABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAt10cmFrAAAAXHRraGQAAAADAAAA",
  "AAAAAAAAAAABAAAAAAAABYkAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAA",
  "AAAAAAAAAABAAAAAAeAAAANWAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAWJAAAAAAABAAAA",
  "AAJVbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAwAAAARAAVxwAAAAAALGhkbHIAAAAAAAAAAHZp",
  "ZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZQAAAAIBbWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAA",
  "JGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAABwXN0YmwAAADBc3RzZAAAAAAAAAAB",
  "AAAAsWF2YzEAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAB4ANWAEgAAABIAAAAAAAAAAEVTGF2YzYw",
  "LjMxLjEwMiBsaWJ4MjY0AAAAAAAAAAAAAAAY//8AAAA0YXZjQwFCwB7/4QAcZ0LAHtmB4G35pqAg",
  "ICgAAAMACAAAAwGAeLFzQAEABWjJYyyAAAAAE2NvbHJuY2x4AAEAAQABAAAAABRidHJ0AAAAAAAB",
  "8iEAAfIhAAAAGHN0dHMAAAAAAAAAAQAAACIAAAIAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAAcc3Rz",
  "YwAAAAAAAAABAAAAAQAAACIAAAABAAAAnHN0c3oAAAAAAAAAAAAAACIAAAsrAAAAJgAAAFcAAACr",
  "AAAAsQAAAFMAAADcAAAAfgAAAdQAAAEIAAACFQAAARYAAAI8AAABgAAAA3kAAAJPAAAEbQAAAxYA",
  "AAU2AAADZQAABZwAAALsAAAFXwAAAzUAAAUBAAADLAAABCIAAAJYAAADSwAAAZgAAAK7AAAA2gAA",
  "AT8AAABiAAAAFHN0Y28AAAAAAAAAAQAAA+MAAABidWR0YQAAAFptZXRhAAAAAAAAACFoZGxyAAAA",
  "AAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAC1pbHN0AAAAJal0b28AAAAdZGF0YQAAAAEAAAAATGF2",
  "ZjYwLjE2LjEwMAAAAAhmcmVlAABYPm1kYXQAAAJ/BgX//3vcRem95tlIt5Ys2CDZI+7veDI2NCAt",
  "IGNvcmUgMTY0IHIzMTA4IDMxZTE5ZjkgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxl",
  "ZnQgMjAwMy0yMDIzIC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9u",
  "czogY2FiYWM9MCByZWY9NSBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgxOjB4MTMxIG1lPXVtaCBz",
  "dWJtZT0xMCBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTI0IGNo",
  "cm9tYV9tZT0xIHRyZWxsaXM9MiA4eDhkY3Q9MCBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bz",
  "a2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTEgbG9va2FoZWFkX3RocmVhZHM9MSBz",
  "bGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBh",
  "dD0wIHN0aXRjaGFibGU9MSBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MCB3ZWlnaHRwPTAg",
  "a2V5aW50PTI1MCBrZXlpbnRfbWluPTI0IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19s",
  "b29rYWhlYWQ9NjAgcmM9Y3JmIG1idHJlZT0xIGNyZj0zMC4wIHFjb21wPTAuNjAgcXBtaW49MCBx",
  "cG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAIpGWIhBPEYoAAih6v",
  "vvvvvvvvvvvvvvvvvvvvvvvvvvvvqJrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrr/4f8KBSBFPQXuCUMfbMcfDqBpF+fPXv1cY//ixkt/L8V35x/14Qq8mPhXj9cNfTBOXmbn9",
  "QnX/sXtbCgQhCy8rFu5l7WJ0+mFMPHS6hGuuuv//7QouWMBbgyJx8SH/+HjAUdKtaOf4U+k0gnMk",
  "+n1H11/Af4BCLEQPGnvBoX981P+s5/gmIYi/tx+z+n/w8fR6rbfThVGsZZHueGR7qPrqJq///4fB",
  "BbuodFPSwf/kWKfzSn0pBCCS3//EEtjBZGfid8a3qHa+1vs34TDF4zd7/P2Rk0xfBt0X1x1+v6af",
  "Scn/0/IoZrrr/a328YGnt+EIyXP+mDMg0iz8Jgn4qal68n/Sn/D5af0+k0+CAye6heuvT//wQB6d",
  "m46LCPHP/8r5WFGigDUTXXXHQwX//0VEo/9LfS2RRd3fX//9oIQQRql3tbYmL2bCTP/yeZaUD6Uh",
  "9t8kP6TT6U0yLrrr7W9rfiw9v2/Ba1LWvJG8+EhpmFBlU5mJWY/0oHwmI15v0pp9KJBCZPqHa646",
  "Gm+/3v4//ND/x0//JCFNz9QrXXX/D/4UDV+M06hH9Jh/woECb8OPU33+f0/wnxztvglMwdQ3/Zvt",
  "LCoS4b8f/ltbYm+CYcT/k7hXSn0Snw8EM3/SifOkEJpf//T8EATzoahGv+0P2KFAteGzhTe8/Zvt",
  "bCnGb5mFJ9QuKOiU+nph4Mdv4pT48nT6UT4IDJ9Q/Xw//4TDErF6HqGcP//CYcmT2LqHa6646Hv/",
  "80JoKEa6nFb7l1L2t7W/CYav+8/54/j8SWBTn5vfwKYOjfi//9IeNI7cOijpRPpTTBAHqeofr/a2",
  "1vgmDx/+39hH+AQTDwPGnv8DJAOWfj//hD5gWV3x07/+M9/pTT6USCEYn1Dtf//8JhS8y8v1Cv//",
  "8JhgzEq836hmuuu+Ohr/vPD/1KH/BCKp1UEtdf//ZsKBjhCKSlsv7e1vsxwo605GVyQ+WA3/0p/y",
  "dPpRPggDzf+lE+dIIR0vx0N//Hu////BCbgTdwetYvaX4sxfvb/4TFpWt9pfh4ZyeoIxTfpRPpP4",
  "sKV/jVOf6U/5OH0n+RQr0//5F6f+XwQB7jFFD9dcdGf/+WH/48YVGYXA+4FFlsLK/+n04fFUP/5g",
  "sA4IDtf/rP8EFY5X//+8EIvBCmWD2/tbJy+CARND+1PocYfRmJmf/X64IT4L5btQv//4BBCHBr2X",
  "9LeX+E3MxB37Xkh0Uc6J9dR4Jw0355cIxS/s1CV/ggMHve1f4fz4fP5WP+cQwGCEnE2VDv//lghD",
  "ka8M1F/0hEsvBMLWx9rUJh0UzSefzXghD1r/4LDN4VXTxQ/9sn/BNb96qCHhT55guCEETX/4A6fB",
  "AEw5ljL4sW6ihGu/CIYB/w8HuLV9xDT3hf//Dwvr/mH/CjnHuij7oZaH/hL/wl0b8mVDv+of8g+G",
  "gyy223tt/7/cWCv/D7xz1wD//D293jLR+F/+HhGjqCH8Jr/yOCQMssPi3229tv/Hy9tvbPv/VHdq",
  "D/wkeHBQ/Bep3b/H//CRstPKRdFI6D//h7W0PmoZrrrrvrrvvvvrrrrvvrrrvvrrvrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
  "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrwAAAAiQZo4J4AqA9wzSguPPLhCBDn+",
  "Xyz4QhY/AgZJckKCOAKugAAAAFNBmlQfgCtNqaZIaEzigblhs/Dx+TLho/B35Qtqsv+K8r0uGMCh",
  "oRw59cIQ58PfD3w98PfD3w98PfD3w98PfD3w98PfD3w98PfD3w98PfD3w98OQAAAAKdBmnYXgCtF",
  "yZB3N5h/+omkJizZ8mcR/MMCGq6qqqqrxH2YQMNquqqvWvaEn1VVVQ0eHReX98uuUgYrN63xJlWV",
  "VVho8Pw8fzeEw/4oNVyf4cepxHiP8osnk8NHnh4/DmTr7MO1We83wp9OElX6fsX1XVQ1/y30IHKu",
  "q/2NJ+Gfh74e+Hvh74e+Hvh74e+Hvh74e+Hvh74e+Hvh74e+Hvh74e+Hvh74dgAAAK1BmpIF4ArT",
  "kzDH69UpCYYVrLRLRhj+c8Aiymz6wb/d1ogtKutJecwnqtVUM6inbt27c0f/+Ew+L/XeBDl1/2MD",
  "SqqrE2KqkTC+zIZP54ZwnDwj//1rDp4Z+UYFFVV1NRVVVlUnqJPh6puYrDR4nCccb+ylf8r7w6eJ",
  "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",
].join("");
