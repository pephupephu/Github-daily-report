#!/usr/bin/env node
// 抓 GitHub 日/周/月榜 -> 生成中文 Markdown -> 写 reports/YYYY-MM-DD.md 并追加到 README 索引
// 用法: node trending.mjs [daily|weekly|monthly]
// 可选: GITHUB_TOKEN 提高 API 限额; OPENAI_API_KEY + OPENAI_MODEL 自动生成中文点评

import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const since = process.argv[2] || "daily";
// 报告日期按北京时间算：推送在 04:00（UTC 20:00）时 UTC 还是前一天，用 UTC 日期会把两天的报告算成同一天
const cnDay = (d = new Date()) => new Date(d.getTime() + 8 * 3600e3).toISOString().slice(0, 10);

// 分析后端：自备 key（唯一可靠的 LLM 路径）。没 key 就降级到机器翻译。
// 支持多 key 轮换（OPENAI_API_KEY / _2 / _3 …）：智谱免费档单账号限流，多账号轮流用摊平负载，减少 1305
const LLM_KEYS = [process.env.OPENAI_API_KEY, process.env.OPENAI_API_KEY_2, process.env.OPENAI_API_KEY_3, process.env.OPENAI_API_KEY_4, process.env.OPENAI_API_KEY_5]
  .filter(Boolean);
const LLM = LLM_KEYS.length
  ? { keys: LLM_KEYS, base: process.env.OPENAI_BASE_URL || "https://open.bigmodel.cn/api/paas/v4", model: process.env.OPENAI_MODEL || "glm-4-flash-250414", how: `自备 key（${LLM_KEYS.length} 个轮换）` }
  : null;
const HAS_LLM = !!LLM;
let LLM_KEY_IDX = 0; // 轮换指针
const UA = { "user-agent": "gh-trending-daily", "accept-language": "en-US,en" };
const strip = (s) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
const cn = (n) => (n == null ? "" : String(n).replace(/,/g, ""));

async function scrape(sinceOverride = since) {
  // github.com 的 HTML 页面偶发连接超时，重试 3 次
  let html, lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      html = await (await fetch(`https://github.com/trending?since=${sinceOverride}`, {
        headers: UA,
        signal: AbortSignal.timeout(30000),
      })).text();
      break;
    } catch (e) {
      lastErr = e;
      process.stderr.write(`抓取失败(${i + 1}/3)：${e.cause?.code || e.message}\n`);
      await new Promise((r) => setTimeout(r, 3000 * (i + 1)));
    }
  }
  if (!html) throw new Error(`无法访问 github.com/trending：${lastErr?.cause?.code || lastErr?.message}`);
  const rows = html.split('<article class="Box-row"').slice(1).map((a) => {
    // 今日新增数字可能被 <span>/<svg> 包起来，先去标签再匹配，否则会整列空白
    const plain = a.replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/g, "&");
    return {
      repo: (a.match(/<h2[\s\S]*?href="\/([^"]+)"/) || [])[1],
      lang: (a.match(/itemprop="programmingLanguage">([^<]+)</) || [])[1] || "—",
      desc: strip((a.match(/<p class="col-9[^"]*"[\s\S]*?>([\s\S]*?)<\/p>/) || [])[1] || ""),
      today: cn((plain.match(/([\d,]+)\s*stars?\s*today/i) || [])[1]),
    };
  }).filter((r) => r.repo);
  if (!rows.length) throw new Error("页面里没解析出任何仓库（可能被反爬或改版）");
  return rows;
}

// GitHub 反爬时 HTML 页会超时/空，回退到官方搜索 API 按活跃度拉榜，保证每天有榜可发
async function searchFallback(exclude = new Set(), per = 25) {
  const h = { ...UA, accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) h.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const sinceDays = since === "weekly" ? 14 : 2; // 周榜放宽到近两周
  const from = new Date(Date.now() - sinceDays * 864e5).toISOString().slice(0, 10);
  // 候选池和主榜一致：只补 90 天内新建的仓库，避免为了凑数把常青树塞回来
  const created = new Date(Date.now() - OLD_MS).toISOString().slice(0, 10);
  const q = encodeURIComponent(`pushed:>${from} created:>${created} stars:>50`);
  const out = [];
  // shortcut: 最多翻 5 页（500 条）；只要第一页的话前排全是近 15 天已推过的常客，补不满
  for (let page = 1; page <= 5 && out.length < per; page++) {
    const url = `https://api.github.com/search/repositories?q=${q}&sort=stars&order=desc&per_page=100&page=${page}`;
    let res, lastErr;
    for (let i = 0; i < 3; i++) {
      try {
        res = await fetch(url, { headers: h, signal: AbortSignal.timeout(30000) });
        if (res.ok) break;
        lastErr = new Error(`搜索 API HTTP ${res.status}`);
      } catch (e) { lastErr = e; }
      await new Promise((r) => setTimeout(r, 4000 * (i + 1)));
    }
    if (!res?.ok) throw lastErr || new Error("搜索 API 无响应");
    const items = (await res.json()).items || [];
    for (const it of items) {
      if (!it.full_name || exclude.has(it.full_name)) continue;
      out.push({ repo: it.full_name, lang: it.language || "—", desc: it.description || "", today: "", url: `https://github.com/${it.full_name}` });
      if (out.length >= per) break;
    }
    if (items.length < 100) break;
  }
  return out;
}

// 描述相似度：用去停用词后的词袋 Jaccard。两篇简介共用词占比高 → 判为"介绍重复"。
function descJaccard(a, b) {
  const tok = (s) => new Set(String(s || "").toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/).filter((w) => w.length > 3 && !STOPWORDS.has(w)));
  const A = tok(a), B = tok(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}
const STOPWORDS = new Set(["github", "repo", "repository", "with", "for", "and", "the", "that", "this", "you", "your", "use", "using", "used", "from", "into", "which", "their", "what", "library", "project", "tool", "open", "source"]);
// 新锐门槛：首次发布时间(created)距今超过 2 周(14 天)的仓库不进推送
const FRESH_MS = 14 * 864e5;
// 老仓库门槛：创建超过 90 天的不再推（即使今天还在涨；deepseek-harness 这类常青树已超期）
const OLD_MS = 90 * 864e5;
// 今日增长数据是否已知且非零：带真实"今日 +N"的仓库优先保留，不被新锐门槛/去重剔除
function hasToday(r) { const v = String(r.today ?? "").replace(/,/g, "").trim(); return v !== "" && v !== "0"; }

// 去重 + 补齐到 count：先剔昨天推过的，再剔 desc 相似的（两两比，去掉后出现那个），
// 再从 GitHub 拉增长快的仓库补足，保证每天都是新面孔。
async function dedupeAndFill(list, prevSet, count) {
  const kept = list.filter((r) => !prevSet.has(r.repo));   // 剔昨天推过的，保证每天新面孔（不被 hasToday 短路）
  const filtered = [];
  const seen = new Set();
  for (const r of kept) {
    if (seen.has(r.repo)) continue;
    const dup = filtered.find((k) => descJaccard(k.desc, r.desc) >= 0.45);
    if (dup) {
      process.stderr.write(`[去重] ${r.repo} 与 ${dup.repo} 简介相似，剔除\n`);
      continue;
    }
    seen.add(r.repo);
    filtered.push(r);
  }
  if (filtered.length >= count) return filtered.slice(0, count);
  const exclude = new Set([...prevSet, ...filtered.map((r) => r.repo)]);
  const fill = await searchFallback(exclude, count - filtered.length).catch((e) => { process.stderr.write(`[去重] 搜索补齐失败：${String(e.message || e).slice(0, 80)}\n`); return []; });
  for (const r of fill) {
    if (seen.has(r.repo)) continue;
    Object.assign(r, await meta(r.repo).catch(() => ({})));
    seen.add(r.repo);
    filtered.push(r);
    if (filtered.length >= count) break;
  }
  if (filtered.length < count) process.stderr.write(`[去重] 只够 ${filtered.length} 个仓库（目标 ${count}）\n`);
  return filtered;
}

// Semantic de-dup via LLM: given repos + their Chinese notes, ask the model
// which repos are functionally redundant (keep the highest-star one per group).
// Returns the list of repo full_names to drop.
async function llmDedupe(repos, notes) {
  const list = repos.map((r, i) => `- ${r.repo} (stars:${r.stars ?? 0}) :: ${(notes[i]?.是什么 || r.desc || "").slice(0, 60)}`).join("\n");
  const j = await askJSON(
    "你是编辑。给出一批 GitHub 仓库及其中文介绍。找出其中「介绍/功能重复」的仓库——即两个或更多仓库做的事明显是同一类、读者会觉得重复。每组只保留 star 数最高的那个，其余列入剔除名单。",
    `仓库列表：\n${list}\n\n输出 JSON：{"drop":["要剔除的 full_name，如 owner/repo"]}。没有重复就输出 {"drop":[]}。`,
    0.3,
  );
  const drop = (j?.drop || []).filter((n) => repos.some((r) => r.repo === n));
  return drop;
}

async function meta(repo) {
  const h = { ...UA, accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) h.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const j = await (await fetch(`https://api.github.com/repos/${repo}`, { headers: h })).json();
  return {
    stars: j.stargazers_count ?? 0,
    forks: j.forks_count ?? 0,
    created: (j.created_at || "").slice(0, 10),
    license: j.license?.spdx_id || "",
    topics: (j.topics || []).slice(0, 8),
    homepage: j.homepage || "",
    description: j.description || "",
  };
}

async function readme(repo) {
  const res = await fetch(`https://api.github.com/repos/${repo}/readme`, { headers: { ...UA, accept: "application/vnd.github.raw" } });
  return res.ok ? (await res.text()).slice(0, 8000) : "(无 README)";
}

// 翻译源：按顺序试，记住第一个能用的（sticky），后面不再重试坏源。
// googleapis 的 gtx 端点是未公开接口，会被数据中心 IP 屏蔽，所以必须有备胎。
const TRANSLATORS = [
  { name: "googleapis", build: (t) => `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(t)}`,
    parse: (j) => (j?.[0] || []).map((s) => s[0]).join("") },
  { name: "mymemory", build: (t) => `https://api.mymemory.translated.net/get?q=${encodeURIComponent(t)}&langpair=en|zh-CN`,
    parse: (j) => j?.responseData?.translatedText || "" },
  { name: "simplytranslate", build: (t) => `https://simplytranslate.org/api/translate/?engine=google&from=en&to=zh-CN&text=${encodeURIComponent(t)}`,
    parse: (j) => j?.translation?.translated || "" },
];
let activeTranslator = TRANSLATORS[0];
const translatorStats = {};

async function translate(text) {
  if (!text?.trim()) return "";
  const t = text.slice(0, 1800);
  for (const api of [activeTranslator, ...TRANSLATORS.filter((x) => x !== activeTranslator)]) {
    try {
      const r = await fetch(api.build(t), { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const out = api.parse(await r.json());
      if (out && /[一-龥]/.test(out)) {          // 确认真的翻出中文了
        activeTranslator = api;                  // 粘住好用的源
        translatorStats[api.name] = (translatorStats[api.name] || 0) + 1;
        return out.replace(/[ \t]+/g, " ").trim();
      }
      throw new Error("返回结果里没有中文");
    } catch {
      translatorStats[`${api.name}:失败`] = (translatorStats[`${api.name}:失败`] || 0) + 1;
    }
  }
  return "";
}

// 翻译前先清掉噪音：徽章、图片、原始 HTML、HTML 注释 —— 它们占一半篇幅且翻译不出信息
function cleanMarkdown(md) {
  return md
    .replace(/<!--[\s\S]*?-->/g, "")          // HTML 注释
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")    // 图片
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "") // 徽章
    .replace(/<[^>]+>/g, "")                 // 原始 HTML 标签
    .replace(/^\s*\|[\s:|-]+\|\s*$/gm, "")   // 表格分隔行
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// 按段落切块，每块不超过 limit；代码块整块跳过（翻译代码只会变噪音）
function chunkForTranslate(md, limit = 1500) {
  const out = [];
  let buf = "", inFence = false;
  for (const line of md.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; buf += line + "\n"; continue; }
    if (inFence) { buf += line + "\n"; }
    else if (buf.length + line.length > limit) { out.push(buf.trim()); buf = ""; buf += line + "\n"; }
    else { buf += line + "\n"; }
    if (buf.length > limit * 2) { out.push(buf.trim()); buf = ""; }
  }
  if (buf.trim()) out.push(buf.trim());
  return out.filter(Boolean);
}

// 整篇翻译 README，带进度和节流。预算 3500 字符/项目 —— MyMemory 匿名额度是全站
// 每天 5 万字符，12 个项目 × 3500 才 4.2 万，留点余量。
async function translateReadme(repo, budget = 3500) {
  const md = cleanMarkdown(await readme(repo.repo));
  if (!md) return { text: "", chunks: 0, truncated: false };
  const chunks = chunkForTranslate(md);
  const parts = [];
  let used = 0;
  for (const [i, c] of chunks.entries()) {
    if (used >= budget) return { text: parts.join("\n\n"), chunks: i, truncated: true };
    process.stderr.write(`    翻译 ${repo.repo} 块 ${i + 1}/${chunks.length}\n`);
    const t = await translate(c);
    parts.push(t || c);
    used += c.length;
    await new Promise((r) => setTimeout(r, 250)); // 别把 Google 打到限流
  }
  return { text: parts.join("\n\n"), chunks: chunks.length, truncated: false };
}

// 不同后端对 response_format 支持不一致，靠提示词 + 抽取 + 重试兜底
const NO_MD = "\n\n只输出一个 JSON 对象，不要任何解释文字、不要 Markdown 代码块、不要 OK/好的之类的前缀。";

// 从模型回复里抠出 JSON（模型爱加 ```json 包裹、前后废话）
function extractJSON(text) {
  if (!text) throw new Error("空回复");
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = (fence ? fence[1] : text).trim();
  try {
    return JSON.parse(raw);
  } catch {
    const s = raw.indexOf("{"), e = raw.lastIndexOf("}");
    if (s >= 0 && e > s) return JSON.parse(raw.slice(s, e + 1));
    throw new Error("回复里找不到 JSON");
  }
}

async function askJSON(system, user, temperature = 0.3) {
  let lastErr;
  // 每次调用轮换起始 key，把请求摊到不同账号上
  for (let attempt = 0; attempt < LLM.keys.length + 2; attempt++) {
    const key = LLM.keys[LLM_KEY_IDX % LLM.keys.length];
    LLM_KEY_IDX++;
    try {
      const res = await fetch(`${LLM.base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: LLM.model,
          temperature,
          messages: [
            { role: "system", content: system + NO_MD },
            { role: "user", content: user + (attempt ? `\n\n【第 ${attempt + 1} 次尝试】上一次你的回复不是合法 JSON。必须只输出 JSON 对象本身，第一个字符是 {，最后一个字符是 }。` : "") },
          ],
        }),
      });
      // 后端返回的不是 JSON（比如被网关拦截返回 "OK"）—— 明确报错，别让 JSON.parse 崩掉
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 150)}`);
      try {
        const body = JSON.parse(text);
        const content = body.choices?.[0]?.message?.content;
        if (typeof content !== "string" || !content.trim())
          throw new Error(`空回复（finish_reason: ${body.choices?.[0]?.finish_reason || "-"}）`);
        return extractJSON(content);
      } catch (e) {
        throw new Error(`后端未返回预期 JSON（${e.message.slice(0, 80)}；content-type: ${res.headers.get("content-type")}，开头: ${JSON.stringify(text.slice(0, 60))}）`);
      }
    } catch (e) {
      lastErr = e;
      // 1305/1302 是账号级限流 → 立刻换下一个 key 重试，不干等；只有 key 都试过才退避
      if (/HTTP 429|1302|1305|速率|过大/.test(e.message)) {
        if (attempt < LLM.keys.length + 1) {
          process.stderr.write(`[大模型] ${String(e.message).slice(0, 60)} → 换下一个 key 重试\n`);
          continue;
        }
        process.stderr.write(`[大模型] 全部 key 都限流，60s 后重试\n`);
        await new Promise((r) => setTimeout(r, 60000));
        continue;
      }
      const wait = 800 * (attempt + 1);
      process.stderr.write(`[大模型] ${String(e.message).slice(0, 60)}，${wait / 1000}s 后重试\n`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastErr;
}

// 大厂“核心大模型”扫描：只读官方源；只收当天、真开源、非小版本、带效果与核心进步的核心模型
const MODEL_VENDORS = [
  { name: "Google", aliases: ["google deepmind", "deepmind"], official: ["https://blog.google", "https://deepmind.google", "https://ai.google.dev"], source: ["https://github.com/google", "https://github.com/google-gemini", "https://huggingface.co/google", "https://huggingface.co/google-deepmind"], pages: ["https://blog.google/innovation-and-ai/models-and-research/", "https://deepmind.google/models/", "https://ai.google.dev/gemini-api/docs/models", "https://github.com/google-gemini"] },
  { name: "Anthropic", aliases: ["claude"], official: ["https://www.anthropic.com", "https://anthropic.com", "https://claude.com", "https://docs.claude.com", "https://platform.claude.com"], source: ["https://github.com/anthropics", "https://huggingface.co/anthropic"], pages: ["https://www.anthropic.com/news", "https://www.anthropic.com/research", "https://github.com/anthropics"] },
  { name: "MiniMax", aliases: ["minimax ai"], official: ["https://www.minimax.io", "https://minimax.io", "https://www.minimaxi.com", "https://minimaxi.com"], source: ["https://github.com/MiniMax-AI", "https://github.com/minimax-ai", "https://huggingface.co/MiniMaxAI", "https://huggingface.co/minimaxai"], pages: ["https://www.minimax.io/blog", "https://github.com/MiniMax-AI", "https://huggingface.co/MiniMaxAI"] },
  { name: "DeepSeek", aliases: ["deepseek ai"], official: ["https://www.deepseek.com", "https://deepseek.com", "https://api-docs.deepseek.com"], source: ["https://github.com/deepseek-ai", "https://huggingface.co/deepseek-ai"], pages: ["https://api-docs.deepseek.com", "https://github.com/deepseek-ai", "https://huggingface.co/deepseek-ai"] },
  { name: "Moonshot AI", aliases: ["moonshot", "kimi", "月之暗面"], official: ["https://www.moonshot.ai", "https://moonshot.ai", "https://platform.moonshot.ai", "https://kimi.moonshot.cn", "https://www.moonshot.cn", "https://moonshot.cn"], source: ["https://github.com/MoonshotAI", "https://github.com/moonshotai", "https://huggingface.co/moonshotai"], pages: ["https://www.moonshot.ai", "https://platform.moonshot.ai", "https://github.com/MoonshotAI"] },
];

const hasPrefix = (url, prefixes) => prefixes.some((prefix) => {
  const u = String(url || ""); const p = String(prefix || "").replace(/\/$/, "");
  return u === p || u.startsWith(p + "/") || u.startsWith(p + "?") || u.startsWith(p + "#");
});
const vendorOf = (m) => {
  const name = String(m.vendor || "").toLowerCase();
  return MODEL_VENDORS.find((v) => [v.name, ...(v.aliases || [])].some((a) => name.includes(a.toLowerCase())));
};
const htmlText = (s) => strip(String(s || "")
  .replace(/<script[\s\S]*?<\/script>/gi, "")
  .replace(/<style[\s\S]*?<\/style>/gi, ""))
  .replace(/&[a-z]+;|&#\d+;/gi, " ").replace(/\s+/g, " ").trim().slice(0, 12000);

function validModelRelease(m, day) {
  if (!m || m.releasedAt !== day || m.openSource !== true || m.coreModel !== true || m.minorVersion !== false) return false;
  if (![m.model, m.intro, m.results, m.improvement, m.openSourceUrl, m.license].every((x) => String(x || "").trim())) return false;
  if (!String(m.officialUrl || "").startsWith("http")) return false;
  const vendor = vendorOf(m);
  if (!vendor) return false;
  if (!hasPrefix(m.officialUrl, vendor.official)) return false;
  if (!hasPrefix(m.openSourceUrl, vendor.source)) return false;
  return true;
}

const normName = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const HF_ORGS = {
  google: ["google", "google-deepmind", "deepmind"],
  anthropic: ["anthropic"],
  minimax: ["minimaxai", "minimax"],
  deepseek: ["deepseek-ai", "deepseek"],
  "moonshot ai": ["moonshotai", "moonshot-ai", "moonshot"],
};

// 用 HF 官方组织当天新建的仓库反查模型：LLM 会凭记忆把老模型写成"今天发布"，
// 只有官方 HF 仓库的 createdAt 才算数，顺带拿到真实 license 和权重地址。
async function findOfficialHFModel(m, day) {
  const vendor = vendorOf(m); if (!vendor) return null;
  const orgs = HF_ORGS[vendor.name.toLowerCase()] || [];
  const target = normName(m.model); if (!target || !orgs.length) return null;
  const fields = ["createdAt", "lastModified", "tags", "siblings", "cardData", "private"].map((f) => `expand[]=${f}`).join("&");
  for (const org of orgs) {
    const url = `https://huggingface.co/api/models?author=${encodeURIComponent(org)}&search=${encodeURIComponent(m.model)}&sort=createdAt&direction=-1&limit=50&${fields}`;
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
    if (!res.ok) continue;
    const items = await res.json();
    const hit = (Array.isArray(items) ? items : []).find((it) => {
      const repo = String(it.id || "").split("/")[1] || "";
      if (!repo || it.private) return false;
      const idn = normName(repo);
      return idn === target || (target.length >= 3 && idn.includes(target)) || (target.length >= 6 && target.startsWith(idn) && idn.length >= 4);
    });
    if (!hit) continue;
    const created = String(hit.createdAt || "").slice(0, 10);
    if (created !== day) continue;
    const hasWeights = (hit.siblings || []).some((s) => /\.(safetensors|bin|gguf|pt|pth|ckpt|onnx)$/i.test(String(s.rfilename || s)));
    if (!hasWeights) continue;
    const tags = hit.tags || [];
    const licenseTag = tags.find((t) => String(t).startsWith("license:"));
    return {
      repo: hit.id,
      url: `https://huggingface.co/${hit.id}`,
      created,
      license: hit.cardData?.license_name || hit.cardData?.license || (licenseTag ? String(licenseTag).slice(8) : ""),
    };
  }
  return null;
}

const hasCN = (s) => /[\u4e00-\u9fa5]/.test(String(s || ""));

async function translateCNKeepNames(text, keepNames = []) {
  let source = String(text || "").trim(); if (!source) return "";
  const keep = [...new Set(keepNames.filter(Boolean).map(String))].sort((a, b) => b.length - a.length);
  const saved = [];
  for (const name of keep) {
    const token = `__KEEP_${saved.length}__`;
    if (!source.includes(name)) continue;
    source = source.split(name).join(token); saved.push([token, name]);
  }
  let out = await translate(source).catch(() => "");
  for (const [token, name] of saved) out = out.split(token).join(name);
  return out.trim();
}

async function translateModelReleaseFields(m) {
  const originalResults = String(m.results || "").trim();
  const originalImprovement = String(m.improvement || "").trim();
  const keepNames = [m.model, m.previousModel, m.vendor, "Nano Banana 3", "MiniMax M4", "Opus 5.5", "Fable 5", "DeepSeek", "Moonshot AI", "Kimi", "月之暗面"];
  const j = await askJSON(
    "把用户提供的 results（效果）与 improvement（相比之前核心进步）**内容**翻译成自然中文。" +
    "不翻译/不改名模型名、仓库名、产品名、benchmark 名、Nano Banana 3、MiniMax M4、Opus 5.5、Fable 5；" +
    "保留数字、百分比、单位、指标名；不编造；原文已中文也可润色中文但不改事实。" +
    '输出 {"results":"中文效果","improvement":"中文核心进步"}。',
    JSON.stringify({ results: originalResults, improvement: originalImprovement }), 0.1,
  ).catch(() => null);
  let results = String(j?.results || "").trim();
  let improvement = String(j?.improvement || "").trim();
  if (!hasCN(results)) results = await translateCNKeepNames(originalResults, keepNames);
  if (!hasCN(improvement)) improvement = await translateCNKeepNames(originalImprovement, keepNames);
  return { ...m, results: results || originalResults, improvement: improvement || originalImprovement };
}

// ---- 模型介绍字段去重：效果/进步不能互相照抄，不同模型不能出现重复句 ----
const splitModelSentences = (text) => (String(text || "").match(/[^。！？；!?;\n]+(?:[。！？；!?;]+|$)/g) || []).map((s) => s.trim()).filter(Boolean);
const modelSimText = (text) => String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
function modelBigrams(text) {
  const s = modelSimText(text); const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}
function modelCoverage(sentence, reference) {
  const a = modelBigrams(sentence), b = modelBigrams(reference);
  if (!a.size || !b.size) return 0;
  let hit = 0; for (const g of a) if (b.has(g)) hit++;
  return hit / a.size;
}
function nearDupModelSent(a, b, minBoth = 0.72) {
  const na = modelSimText(a), nb = modelSimText(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 6 && nb.includes(na)) return true;
  if (nb.length >= 6 && na.includes(nb)) return true;
  if (na.length < 12 || nb.length < 12) return false;
  return modelCoverage(a, b) >= minBoth && modelCoverage(b, a) >= minBoth;
}
function dedupeModelSentences(text, minBoth = 0.72) {
  const kept = [];
  for (const s of splitModelSentences(text)) {
    if (kept.some((k) => nearDupModelSent(s, k, minBoth))) continue;
    kept.push(s);
  }
  return kept.join("");
}
const MODEL_TOKEN_STOP = new Set(["that","this","with","from","using","based","into","over","than","more","less","supports","support","overview","introduction","model","models","benchmark","benchmarks","leaderboard","leaderboards","result","results","score","scores","performance","evaluation","evaluations","license","source","open","weights","parameters","params","context","token","tokens","input","output","language","languages","english","chinese","python","github","huggingface","https","http","www","json","yaml","text","image","images","video","audio","code","api","apis","llm","llms","json","sdk","cli","url","pdf","png","jpg","jpeg","mp4","gpu","cpu","ram","vram","sota","state","art","moe","rag","asr","tts","ocr","vlm","mllm","data","dataset","datasets","leaderboard","etc","and","the","for"]);
const normModelReadme = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const modelUrlKey = (u) => String(u || "").toLowerCase().replace(/[?#].*$/, "").replace(/[)\].>,，。；;]+$/g, "").replace(/\/+$/, "");
function modelDistinctiveTokens(text) {
  const toks = String(text || "").match(/[A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)*/g) || [];
  return [...new Set(toks.map((t) => t.trim()).filter((t) => {
    if (t.length < 4) return false;
    const low = t.toLowerCase();
    if (MODEL_TOKEN_STOP.has(low) || /^v?\d+(\.\d+)*$/.test(low)) return false;
    return /[A-Z0-9]|[-_.]/.test(t);
  }))];
}
function sanitizeModelSentence(sentence, ownReadmeLower, ownNorm, ownNameNorm) {
  const m = sentence.match(/^([\s\S]*?)([。！？!?；;]*)$/);
  let body = m ? m[1] : sentence, end = m ? (m[2] || "") : "";
  const hasOwnUrl = (u) => {
    const key = modelUrlKey(u);
    if (key.length < 8) return false;
    return ownReadmeLower.includes(key) || ownNorm.includes(normModelReadme(key.replace(/^https?:\/\//, "")));
  };
  const parts = body.split(/([，,；;])/);
  const kept = [];
  for (let i = 0; i < parts.length; i += 2) {
    let c = parts[i]; if (!c || !c.trim()) continue;
    c = c.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, (all, label, url) => hasOwnUrl(url) ? all : label)
      .replace(/https?:\/\/[^\s)\]）>，。；;]+/g, (u) => hasOwnUrl(u) ? u : "");
    // 子句里出现本模型 README 没有的英文专名/benchmark/链接：多半是串了别的模型，整句不要
    const bad = modelDistinctiveTokens(c).some((t) => {
      const key = t.toLowerCase().replace(/[^a-z0-9]+/g, "");
      return !ownNorm.includes(key) && !ownNameNorm.includes(key);
    });
    if (bad) continue;
    const clean = c.replace(/\s+/g, " ").trim();
    if (clean) kept.push(clean);
  }
  if (!kept.length) return "";
  return kept.join("，") + end;
}
function normalizeModelFields(models) {
  const seenAcross = [];
  const isDelta = (s) => /相比|对比|提升|改进|增强|优化|降低|减少|缩短|提高|优于|超过|快于|compared|improve|outperform|faster|better|reduce/i.test(s);
  const isNoData = (s) => {
    const t = String(s || "").trim().replace(/[。.!！?？；;]+$/, "");
    return /^(?:官方)?未(?:公布|公开|提供)/.test(t) && !/[，,；;。]/.test(t);
  };
  const looksLikeResult = (s) => /排名|排行榜|第一|领先|优于|超过|得分|准确率|通过率|基准测试|评测|leaderboard|benchmark|SOTA|state-of-the-art/i.test(s)
    || (/(达到|表现优异|取得了|最高)/.test(s) && /\d/.test(s));
  const endSentence = (s) => { const t = String(s || "").trim(); return !t || /[。！？!?；;]$/.test(t) ? t : `${t}。`; };
  const joinSentenceList = (arr) => arr.map(endSentence).join("");
  const dropNoDataIfSubstantive = (sents) => {
    const good = sents.filter((s) => !isNoData(s));
    return good.length ? good : sents;
  };
  for (const m of models) {
    if (!m || typeof m !== "object") continue;
    const shortName = String(m.model || "").split("/").pop() || "该模型";
    // LLM 一次分析多个模型时可能把别的模型的 benchmark/链接抄进来：用各自 README 校验，剪掉不属于本模型的子句
    const ownReadme = String(m._readme || "");
    if (ownReadme.length > 200) {
      const ownLower = ownReadme.toLowerCase(), ownNorm = normModelReadme(ownReadme);
      const ownNameNorm = normModelReadme([m.model, m.previousModel, m.sourceRepo].join(" "));
      for (const k of ["intro", "results", "improvement"]) {
        m[k] = splitModelSentences(m[k]).map((s) => sanitizeModelSentence(s, ownLower, ownNorm, ownNameNorm)).join("").trim();
      }
    }
    let origIntro = dedupeModelSentences(m.intro, 0.45);
    let introSents = splitModelSentences(origIntro);
    let resSents = dropNoDataIfSubstantive(splitModelSentences(dedupeModelSentences(m.results)));
    let impBefore = dropNoDataIfSubstantive(splitModelSentences(dedupeModelSentences(m.improvement)));
    // 介绍里混进来的评测句（排行榜/得分/基准测试）挪到效果栏，介绍只留是什么、怎么工作
    const introFacts = introSents.filter((s) => !looksLikeResult(s));
    const introResults = introSents.filter(looksLikeResult);
    if (introResults.length && introFacts.length) {
      origIntro = introFacts.join("");
      introSents = introFacts;
      resSents = dropNoDataIfSubstantive(splitModelSentences(dedupeModelSentences(joinSentenceList([...resSents, ...introResults]))));
    }
    // “相比前代”的句子归进步：results 里混入的删掉，让两栏不再重复
    resSents = resSents.filter((s) => !(isDelta(s) && impBefore.some((i) => nearDupModelSent(s, i))));
    resSents = resSents.filter((s) => {
      const dupIntro = introSents.some((r) => nearDupModelSent(s, r)
        || modelCoverage(s, r) >= 0.54
        || (!/\d/.test(s) && modelSimText(s).length >= 10 && modelCoverage(s, r) >= 0.40));
      return !dupIntro && !(modelSimText(s).length >= 14 && modelCoverage(s, origIntro) >= 0.82);
    });
    let results = joinSentenceList(resSents);
    const baseRefs = [...introSents, ...splitModelSentences(results).filter((s) => !isNoData(s))];
    const impSents = impBefore.filter((s) => !baseRefs.some((r) => nearDupModelSent(s, r)) && !(modelSimText(s).length >= 14 && modelCoverage(s, `${origIntro} ${results}`) >= 0.82));
    let improvement = joinSentenceList(impSents);
    // 介绍里如果又写了一遍“相比前代/改进”的效果句，删掉，避免和效果/进步栏重复
    const baseFacts = [...splitModelSentences(improvement), ...splitModelSentences(results)].filter((s) => !isNoData(s));
    const introTrimmed = introSents.filter((s) => !baseFacts.some((r) => {
      if (nearDupModelSent(s, r)) return true;
      const a = modelCoverage(s, r), b = modelCoverage(r, s);
      return Math.min(a, b) >= 0.35 && Math.max(a, b) >= 0.55;
    })).join("");
    if (introTrimmed.trim()) origIntro = introTrimmed;
    let prevShort = String(m.previousModel || "").split("/").pop().trim();
    const shareFamily = (a, b) => {
      const na = modelSimText(a), nb = modelSimText(b);
      if (!na || !nb) return false;
      const min = Math.min(na.length, nb.length);
      let i = 0; while (i < min && na[i] === nb[i]) i++;
      return i >= Math.max(4, Math.min(6, min));
    };
    if (prevShort && !shareFamily(prevShort, shortName)) {
      prevShort = "";
      m.previousModel = "";
    }
    const noCompareLine = prevShort && prevShort.toLowerCase() !== shortName.toLowerCase()
      ? `官方未公布 ${shortName} 与前代 ${prevShort} 的直接对比。`
      : `官方未公布 ${shortName} 与前代的直接对比。`;
    // 去掉“具体分数请参考官方文档”这类跨模型重复的模板尾巴
    results = results.replace(/[，,；;]?\s*(?:具体|详细)?(?:分数|性能|评测|数据|结果|内容)[^。！？；;!?]*请参考官方[^。！？；;!?]*/g, "")
      .replace(/[，,；;]\s*(?=[。！？])/g, "").trim();
    // 清洗后为空或只有通用“未公布”套话：写成带本模型名的句子，避免多个模型出现一模一样的文案
    if (!results.trim() || !/[\p{L}\p{N}]/u.test(results) || /^官方未公布[。.!！]?\s*$/.test(results.trim())) results = `官方未公布 ${shortName} 的公开评测数据。`;
    if (!improvement.trim() || /^官方未公布[。.!！]?\s*$/.test(improvement.trim()) || (/官方未公布/.test(improvement) && /(上一代|前代|之前版本|对比)/.test(improvement) && !improvement.includes(shortName))) improvement = noCompareLine;
    // 跨模型去重：别的模型已经说过的句子，本模型不再复述
    const stripAcross = (text) => splitModelSentences(text).filter((s) => {
      const ns = modelSimText(s);
      if (/未公布/.test(s) || ns.length < 8) return true;
      return !seenAcross.some((p) => nearDupModelSent(s, p));
    }).join("");
    const intro = stripAcross(origIntro) || origIntro;
    results = stripAcross(results) || `官方未公布 ${shortName} 的公开评测数据。`;
    improvement = stripAcross(improvement) || noCompareLine;
    for (const field of [intro, results, improvement]) for (const s of splitModelSentences(field)) seenAcross.push(s);
    m.intro = intro; m.results = results; m.improvement = improvement;
  }
  return models;
}

function hfBaseKey(r) {
  let key = String(r.id || r.modelId || "").split("/").pop().toLowerCase(); if (!key) return "";
  const template = /[-_.](?:comfy|comfyui|gguf|fp8|nf4|bf16|int8|int4|mxfp4|safetensors)$/;
  const quantized = /[-_.](?:gguf|fp8|nf4|bf16|int8|int4|mxfp4)$/;
  let prev;
  do { prev = key; key = key.replace(template, ""); } while (key !== prev);
  prev = ""; while (prev !== key) { prev = key; key = key.replace(quantized, ""); }
  if (key.endsWith("-dev")) key = key.slice(0, -4); else if (key.endsWith("_dev")) key = key.slice(0, -4); else if (key.endsWith(".dev")) key = key.slice(0, -4);
  return key;
}

// 量化/微调/ComfyUI 模板不算新模型：它们常常是几个月前老模型今天新传的副本
const DERIVATIVE_RE = /(?:^|[-_.])(gguf|fp8|fp4|nvfp4|nf4|bf16|int8|int4|mxfp4|awq|gptq|exl2|exl3|mlx|onnx|comfy|comfyui|uncensored|abliterated|heretic|quantized|turbo)(?:$|[-_.])/i;
const baseLikeModel = (id) => !DERIVATIVE_RE.test(String(id || "").split("/").pop().toLowerCase());

function extractImageUrls(html, baseUrl, limit = 4) {
  const out = [];
  const seen = new Set();
  for (const match of String(html || "").matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    const attr = (name) => ((tag.match(new RegExp(`${name}="([^"]*)"`, "i")) || [])[1] || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"');
    const raw = attr("src") || attr("data-src"); if (!raw || raw.startsWith("data:")) continue;
    let url; try { url = new URL(raw, baseUrl).href; } catch { continue; }
    const hay = `${url} ${attr("alt")} ${attr("class")}`.toLowerCase();
    if (!/^https?:\/\//.test(url) || /\.svg(?:\?|$)/.test(url)) continue;
    if (/logo|nav__|nav-|footer|card__img|fill-300x300|super-g|uni-article-hero|uni-article-card/.test(hay)) continue;
    if (seen.has(url)) continue; seen.add(url);
    out.push({ url, alt: attr("alt") || attr("title") || "官方示例图", sourceUrl: baseUrl });
    if (out.length >= limit) break;
  }
  return out;
}

async function scanModelReleases(day) {
  if (!HAS_LLM) return [];
  const scraped = await Promise.all(MODEL_VENDORS.map(async (v) => {
    const pages = await Promise.all(v.pages.slice(0, 4).map(async (url) => {
      try {
        const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20000) });
        return `URL: ${url}\n${htmlText(await res.text()).slice(0, 8000)}`;
      } catch { return `URL: ${url}\n(unreachable)`; }
    }));
    return `### ${v.name} official sources\n${pages.join("\n\n").slice(0, 30000)}`;
  }));
  const j = await askJSON(
    "你是严谨的模型发布核查员。只依据用户提供的官方网页原文判断，不用外部记忆，不猜测。用**中文**。" +
    "硬性规则：intro/results/improvement 里只能引用官方网页原文出现过的数字；没有就写“未公布”，不要估算、换算或编造倍数/百分比/参数/上下文长度。" +
    '输出 {"modelReleases":[...]}。每个条目字段：vendor, model, releasedAt, officialUrl, openSourceUrl, license, intro, results, improvement, previousModel, openSource, coreModel, minorVersion, evidence。' +
    "只收录 releasedAt===用户指定的今天、官方在今天宣布/发布、真正开源（weights/source + license + 官方 openSourceUrl，不只是 API）、核心旗舰/基础大模型、不是小版本迭代/小补丁/子产品的条目。" +
    "intro=模型介绍（只讲是什么、做什么、核心机制，不写评测成绩）；results=官方公布的效果/评测/样例（不要抄 intro，不要写相比前代提升），没有可验证数字就只写官方定性效果，绝不编造；improvement=相比 previousModel 或之前核心版本具体提升了什么（能力/速度/上下文/模态/评测数字），不要抄 intro 或 results，没有官方对比就写\"官方未公布<模型名>与前代的直接对比\"，不要写\"显著提升\"这类空话；previousModel 只有官方页面明确提到同系列前代名称时才填，否则留空；不同模型条目之间禁止出现相同句子；evidence=官方页面证据。" +
    "intro/results/improvement 内容必须用中文；results 要翻译并说清官方效果/评测/样例，improvement 要翻译并说清相比之前核心的进步；保留模型名、仓库名、产品名、benchmark 名、数字、单位，不翻译 Nano Banana 3。" +
    "你要关注 Google(Nano Banana 3 等)、Anthropic(Opus 5.5 / Fable 5 等)、MiniMax(M4 等)、DeepSeek、Moonshot AI(Kimi/月之暗面)、以及其它大厂，但过滤规则不能放宽。没有符合的就 {\"modelReleases\":[]}.",
    `今天=${day}\n\n${scraped.join("\n\n").slice(0, 80000)}`, 0.1,
  );
  const seen = new Set();
  const releases = [];
  for (const m of j?.modelReleases || []) {
    if (!m || !m.model || m.releasedAt !== day) continue;
    const hf = await findOfficialHFModel(m, day).catch(() => null);
    if (!hf) {
      process.stderr.write(`[大模型发布] ${m.model} 在 HF 官方组织查不到当天新建的开源仓库 → 丢弃\n`);
      continue;
    }
    const verified = { ...m, openSourceUrl: hf.url, license: hf.license, releasedAt: hf.created };
    if (!validModelRelease(verified, day)) continue;
    const key = `${vendorOf(verified).name}:${verified.model}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    releases.push(verified);
    if (releases.length >= 5) break;
  }
  const translated = [];
  for (const m of releases) {
    let exampleImages = [];
    try {
      const res = await fetch(m.officialUrl, { headers: UA, signal: AbortSignal.timeout(20000) });
      if (res.ok) exampleImages = extractImageUrls(await res.text(), m.officialUrl, 4);
    } catch {}
    const out = await translateModelReleaseFields(m);
    for (const img of exampleImages) {
      const alt = img.alt && img.alt !== "官方示例图" ? await translateCNKeepNames(img.alt, [m.model]) : img.alt;
      img.alt = alt || img.alt || "官方示例图";
    }
    out.exampleImages = exampleImages;
    translated.push(out);
  }
  return translated;
}

async function scanHFTrendingModels(limit = 8, prevKeys = new Set()) {
  if (!HAS_LLM) return [];
  // HF 默认列表不带 createdAt，显式 expand 才能过滤掉 Mistral-7B 这类老模型
  const fields = ["createdAt", "lastModified", "trendingScore", "pipeline_tag", "library_name", "tags", "siblings", "cardData", "downloads", "likes", "private"].map((f) => `expand[]=${f}`).join("&");
  const list = async (sort) => {
    const res = await fetch(`https://huggingface.co/api/models?sort=${sort}&direction=-1&limit=100&${fields}`, { headers: UA, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`HF API HTTP ${res.status}`);
    return res.json();
  };
  // 同时看「热门」和「最新」两个池子：只按热门取前 8 个，连续几天都会是同一批，昨晚推过的会被全部过滤掉
  const [trending, newest] = await Promise.all([list("trendingScore"), list("createdAt").catch(() => [])]);
  const raw = []; const seenIds = new Set();
  for (const r of [...(Array.isArray(trending) ? trending : []), ...(Array.isArray(newest) ? newest : [])]) {
    const id = String(r?.id || ""); if (!id || seenIds.has(id)) continue;
    seenIds.add(id); raw.push(r);
  }
  const groups = new Map();
  const canonicalScore = (r) => Number(r.trendingScore || 0)
    + (String(r.id || "").toLowerCase().endsWith("-dev") ? 1000 : 0)
    - (/comfy|comfyui|gguf|fp8|nf4|quantized|turbo|uncensored/i.test(String(r.id || "")) ? 500 : 0)
    + (r.library_name === "diffusers" ? 50 : 0);
  const NEW_MODEL_MS = 30 * 864e5;
  for (const r of Array.isArray(raw) ? raw : []) {
    // 只保留 30 天内新建的模型；缺 createdAt 的宁可不要，Mistral-7B/Phi-2 这类老模型会反复刷榜
    const born = r.createdAt ? new Date(r.createdAt) : null;
    if (!born || isNaN(born) || Date.now() - born.getTime() > NEW_MODEL_MS) continue;
    const id = String(r.id || r.modelId || ""); if (!id || r.private) continue;
    const key = hfBaseKey(r); if (!key) continue;
    const tags = r.tags || []; const licenseTag = tags.find((t) => String(t).startsWith("license:"));
    const license = r.cardData?.license_name || r.cardData?.license || (licenseTag ? String(licenseTag).slice(8) : "") || "";
    const hasWeights = (r.siblings || []).some((s) => /\.(safetensors|bin|gguf|pt|pth|ckpt|onnx)$/i.test(String(s.rfilename || s)));
    let group = groups.get(key); if (!group) { group = { key, rep: r, mergedRepos: [], score: canonicalScore(r), license: "", hasWeights: false, created: String(r.createdAt).slice(0, 10) }; groups.set(key, group); }
    group.mergedRepos.push(id); group.score = Math.max(group.score, canonicalScore(r)); group.hasWeights ||= hasWeights; group.license ||= license;
    const betterRep = (baseLikeModel(r.id) && !baseLikeModel(group.rep.id))
      || (baseLikeModel(r.id) === baseLikeModel(group.rep.id) && canonicalScore(r) > canonicalScore(group.rep));
    if (betterRep) { group.rep = r; group.created = String(r.createdAt).slice(0, 10); }
  }
  const prevKeyList = [...prevKeys].filter((k) => k.length >= 6);
  const isPrevGroup = (g) => g.mergedRepos.some((id) => prevKeys.has(normName(id))) || prevKeys.has(normName(g.key)) || prevKeyList.some((k) => g.key.includes(k));
  const ranked = [...groups.values()].filter((g) => g.hasWeights && g.license && baseLikeModel(g.rep.id) && !isPrevGroup(g)).sort((a, b) => b.score - a.score);
  const top = [];
  for (const g of ranked) {
    // 同一次里也别把基座和微调版（Qwen4 / Qwen4-Strata）当两个模型推
    if (top.some((p) => g.key.includes(p.key) || p.key.includes(g.key))) continue;
    top.push(g);
    if (top.length >= limit) break;
  }
  if (!top.length) { process.stderr.write("[HF热门模型] 30 天内没有未推荐过的新模型 → 跳过\n"); return []; }
  const scraped = await Promise.all(top.map(async (g) => {
    const repo = String(g.rep.id || g.rep.modelId || ""); let readme = "";
    try { const res = await fetch(`https://huggingface.co/${repo}/resolve/main/README.md`, { headers: { ...UA, accept: "text/plain" }, signal: AbortSignal.timeout(20000) }); if (res.ok) readme = (await res.text()).slice(0, 9000); } catch {}
    g.readme = readme;
    return `### ${repo}\nMerged templates/repositories: ${g.mergedRepos.join(", ")}\nPipeline: ${g.rep.pipeline_tag || ""}\nLicense: ${g.license}\nTrendingScore: ${g.rep.trendingScore ?? ""}\nDownloads: ${g.rep.downloads ?? ""}\nLikes: ${g.rep.likes ?? ""}\nREADME:\n${readme}`;
  }));
  const HF_SYS = "你是严谨的 Hugging Face 热门模型分析师。只依据用户提供的 HF API + 官方 model card/README，不用外部记忆，不猜测，不编造。用**中文**。" +
    "硬性规则：intro/results/improvement/speed/quality 里只能引用上面 README/API 原文出现过的数字；没有就写“未公布”，不要估算、换算或编造倍数/百分比/参数/上下文长度。" +
    '输出 {"hfTrendingModels":[...]}。字段：model, vendor, pipelineTag, intro, results, improvement, previousModel, speed, quality, replacementAssessment, canReplaceMultimodal, faster, betterQuality, evidence。' +
    "同一个模型的不同模板/量化/ComfyUI/GGUF/dev 等 repo 必须合并，不分开；modelRepo 名与模型名不要翻译；模型名保留原文。" +
    "intro=模型介绍（只讲本模型是什么、做什么、核心机制，不写评测分数，不写相比前代提升）；" +
    "results=仅写本模型官方公布的评测/效果/样例（不要抄 intro，不要写“相比前代”的句子）；" +
    "improvement=仅写本模型 README 明确给出的相比 previousModel 或之前核心版本的具体提升（能力/速度/上下文/模态/评测数字），不要抄 intro 或 results；没有官方对比就写“官方未公布<模型名>与前代的直接对比”，不要写“显著提升”这类空话；" +
    "每个模型的 intro/results/improvement 必须只基于该模型自己的 README，严禁把其它候选模型的 benchmark、分数、能力写进本模型结果，不同模型之间禁止出现相同句子或相同套话；previousModel 只有 README 明确提到同系列前代名称时才填，否则留空，禁止拿其它候选模型或不相关模型充当前代；" +
    "speed=有无官方速度/latency/throughput 证据，没有则明确说未公布；quality=对官方效果的简短定性评价，不要整段照抄 results；open source/weights + license 保留。" +
    "replacementAssessment=是否能替换用户当前的多模态模型：指出适用场景；faster/betterQuality 只有与指定前代或当前 baseline 有官方证据才 true，否则 null；" +
    "不能断言比用户当前模型更快/更好；除非 model card 有证据。精准把握每个模型核心差异。" +
    "intro/results/improvement/replacementAssessment/speed/quality 全部中文；保留 model/repo/product/benchmark 名、数字、单位、license；不翻译 Nano Banana 3。没有可验证内容就说未公布，不凑数。";
  // 一次要 8 个模型的完整字段，回复很容易被截断成半截 JSON；失败就拆成两批、再不行四批
  const askHf = async (list) => (await askJSON(HF_SYS, list.join("\n\n").slice(0, 40000), 0.1))?.hfTrendingModels || [];
  let hfRaw = [];
  try { hfRaw = await askHf(scraped); }
  catch (e) {
    process.stderr.write(`[HF热门模型] 合并请求失败（${String(e.message || e).slice(0, 80)}）→ 拆成两批重试\n`);
    const mid = Math.ceil(scraped.length / 2);
    for (const part of [scraped.slice(0, mid), scraped.slice(mid)]) {
      if (!part.length) continue;
      try { hfRaw.push(...await askHf(part)); } catch (e2) { process.stderr.write(`[HF热门模型] 分批仍失败：${String(e2.message || e2).slice(0, 80)}\n`); }
    }
  }
  const j = { hfTrendingModels: hfRaw };
  const translated = [];
  for (const m of (j?.hfTrendingModels || []).slice(0, limit)) {
    const name = String(m.model || m.sourceRepo || "").trim(); if (!name) continue;
    const group = [...groups.values()].find((g) => hfBaseKey({ id: String(m.sourceRepo || name) }) === g.key) || [...groups.values()].find((g) => g.mergedRepos.some((x) => x.toLowerCase().endsWith(String(name).toLowerCase())));
    // LLM 可能凭记忆补一个不在候选池里的老模型：只认本次 30 天候选池中的基座模型
    if (!group || !top.includes(group)) {
      process.stderr.write(`[HF热门模型] ${name} 不在本次 30 天候选池 → 丢弃\n`);
      continue;
    }
    const repo = String(group.rep.id);
    const url = `https://huggingface.co/${repo}`;
    const modelCard = String(group.readme || "").toLowerCase();
    let previousModel = String(m.previousModel || "").trim();
    if (previousModel) {
      const prevBase = previousModel.split("/").pop().toLowerCase();
      if (prevBase.length < 3 || !(modelCard.includes(previousModel.toLowerCase()) || modelCard.includes(prevBase))) previousModel = "";
    }
    let out = await translateModelReleaseFields({ ...m, model: name, previousModel });   // results + improvement
    const keep = [name, m.vendor, previousModel, repo].filter(Boolean);
    const intro = await translateCNKeepNames(String(m.intro || "").trim(), keep); const speed = await translateCNKeepNames(String(m.speed || "未公布").trim(), keep); const quality = await translateCNKeepNames(String(m.quality || "").trim(), keep); const replacementAssessment = await translateCNKeepNames(String(m.replacementAssessment || "").trim(), keep);
    const item = {
      ...m, ...out, model: name, previousModel, vendor: m.vendor || repo.split("/")[0] || "Hugging Face", sourceRepo: repo, url, officialUrl: url, openSourceUrl: url,
      intro: intro || String(m.intro || name), speed: speed || "未公布", quality, replacementAssessment,
      releasedAt: group?.created || String(group?.rep?.createdAt || "").slice(0, 10),
      canReplaceMultimodal: typeof m.canReplaceMultimodal === "boolean" ? m.canReplaceMultimodal : null,
      faster: typeof m.faster === "boolean" ? m.faster : null, betterQuality: typeof m.betterQuality === "boolean" ? m.betterQuality : null,
      openSource: true, license: group?.license || m.license || "", mergedRepos: group?.mergedRepos || m.mergedRepos || (repo ? [repo] : []), pipelineTag: m.pipelineTag || group?.rep?.pipeline_tag || "",
      sectionTitle: "HF 今日热门 · 开放模型",
    };
    // 只给同进程去重校验用，不写进 reports/latest.json
    Object.defineProperty(item, "_readme", { value: String(group.readme || ""), enumerable: false });
    translated.push(item);
  }
  return translated;
}

const ANALYST = "你是开源情报分析师。读项目的 README 后用**中文**解释它，不要翻译 tagline，要讲清实际工作流程、核心技术机制、谁在用、有什么坑。\n"
  + "硬性规则：正文里不得出现 README 和仓库简介中没有的具体数字、倍数、百分比、对象数量、性能数据；不要估算、不要换算、不要编造性能倍数或对象数量。版本号、模型名、协议名、文件名里的数字可以保留。没有原文数据就只写定性描述。\n"
  + '输出 JSON，字段固定为：{"是什么":"3-5句，讲清打开它之后具体能干什么，具体到功能/命令/工作流层面",'
  + '"核心机制":["4-8条，每条一个技术要点，具体到协议/架构/算法名词"],'
  + '"使用场景":["3-5条，谁在什么情况下用"],'
  + '"坑":["2-4条，许可/硬件/成熟度/合规风险等"],'
  + '"一句话判断":"值不值得抄作业，一句话"}';

const EMPTY = { 是什么: "", 核心机制: [], 使用场景: [], 坑: [], 一句话判断: "", readmeCN: "" };

// LLM 会凭空补“3295 个对象”“快 100 倍”这类 README 里没有的数字。
// 只保留原文出现过的数字；查不到就丢掉整句，宁可少说也不编。
function numericTokens(text) {
  const out = new Set();
  const s = String(text || "").replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xFEE0));
  for (const m of s.matchAll(/(?<![\w.+\-])(\d[\d,]*(?:\.\d+)?)(?![\w.\-])/g)) {
    const n = m[1].replace(/,/g, "");
    if (/^(?:19|20)\d{2}$/.test(n)) continue; // 年份不算数据
    out.add(n);
  }
  return out;
}
// 原文里任何位置出现过的数字都算证据（如 “2x” 支撑 “快 2 倍”），
// 生成文里的数字则用严格边界识别，避免把版本号/模型名当成数据。
function sourceNumbers(text) {
  const out = new Set();
  const s = String(text || "").replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xFEE0));
  for (const m of s.matchAll(/\d[\d,]*(?:\.\d+)?/g)) out.add(m[0].replace(/,/g, ""));
  return out;
}
function keepSupportedSentences(text, sourceNums) {
  return String(text || "").split(/(?<=[。！？；!?;])/).map((s) => s.trim()).filter(Boolean)
    .filter((s) => [...numericTokens(s)].every((n) => sourceNums.has(n))).join("");
}
function firstSentence(text) {
  return String(text || "").split(/(?<=[。！？；!?;])/).map((s) => s.trim()).filter(Boolean)[0] || "";
}

// 新晋潜力仓库：近期新建、从0涨起来的（还没上日榜），放文章最后单独展示
async function risingRepos(max = 5) {
  const h = { ...UA, accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) h.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const onBoard = new Set(repos.map((r) => r.repo));
  const from = new Date(Date.now() - FRESH_MS).toISOString().slice(0, 10);
  const q = encodeURIComponent(`created:>${from} stars:50..30000`);
  const url = `https://api.github.com/search/repositories?q=${q}&sort=stars&order=desc&per_page=50`;
  const res = await fetch(url, { headers: h, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`搜索 API HTTP ${res.status}`);
  const j = await res.json();
  const out = [];
  for (const it of (j.items || [])) {
    if (!it || !it.full_name || onBoard.has(it.full_name)) continue;
    if ((it.pushed_at || "") < new Date(Date.now() - 40e9).toISOString()) continue;
    // 搜索 API 的 stargazers_count 是陈旧索引缓存（常虚高/虚低、满 800 的上限值）
    // 逐个用 /repos 接口拉真实星数+创建时间覆盖，根治 10724/重复 800 这类幻觉
    const real = await meta(it.full_name).catch(() => null);
    const stars = real?.stars ?? it.stargazers_count ?? 0;
    const created = real?.created || (it.created_at || "").slice(0, 10);
    // 硬校验：确属 14 天内新建、真实星数在 50..30000，非 30000 上限值的"假黑马"
    if (!created || created < from) continue;
    if (stars < 50 || stars > 30000) continue;
    out.push({
      repo: it.full_name, lang: it.language || "—",
      desc: it.description || "", stars,
      today: "0", forks: real?.forks ?? it.forks_count ?? 0,
      created, license: (real?.license ?? it.license?.spdx_id) || "",
      topics: (it.topics || []).slice(0, 8), homepage: real?.homepage || it.homepage || "",
      url: `https://github.com/${it.full_name}`,
      featured: true,
    });
  }
  // 新锐感排序：按"平均每天涨星"（星数/存活天数）排，越新又越爆发的排越前
  const daysAlive = (c) => Math.max((new Date() - new Date(c.created)) / 864e5, 1);
  out.sort((a, b) => (b.stars / daysAlive(b)) - (a.stars / daysAlive(a)));
  return out.slice(0, max);
}

// 逐仓库：无 key 就翻译整篇 README，有 key 就深读分析
async function analyze(repo) {
  const md = await readme(repo.repo);
  if (!LLM) {
    const descT = await translate(repo.desc);
    const r = await translateReadme(repo);
    return {
      ...EMPTY,
      是什么: descT || repo.desc,
      一句话判断: descT || repo.desc,
      readmeCN: r.text,
      truncated: r.truncated,
      降级: true,
    };
  }
  try {
    const j = await askJSON(ANALYST, `仓库：${repo.repo}\n语言：${repo.lang}\n简介：${repo.desc}\n\nREADME 摘录：\n${md}`);
    const sourceNums = sourceNumbers([repo.repo, repo.desc, md, ...(repo.topics || [])].join("\n"));
    const clean = (v) => keepSupportedSentences(v, sourceNums);
    const cleanList = (v) => (Array.isArray(v) ? v : [v]).filter(Boolean).map(clean).filter(Boolean);
    const what = clean(j.是什么);
    const judge = clean(j.一句话判断);
    return {
      ...EMPTY,
      是什么: what || repo.desc || "",
      核心机制: cleanList(j.核心机制),
      使用场景: cleanList(j.使用场景),
      坑: cleanList(j.坑),
      一句话判断: judge || firstSentence(what) || "值得关注，具体数据以仓库说明为准",
    };
  } catch (e) {
    // LLM 限流/失败时降级到机翻，别让该仓库变成无内容被质量门槛剔除——保证文章不单薄
    process.stderr.write(`[分析] ${repo.repo} 失败：${e.message.slice(0, 100)} → 降级机翻\n`);
    try {
      const descT = await translate(repo.desc);
      const r = await translateReadme(repo);
      return {
        ...EMPTY,
        是什么: descT || repo.desc,
        一句话判断: descT || repo.desc,
        readmeCN: r.text,
        truncated: r.truncated,
        降级: true,
      };
    } catch {
      return { ...EMPTY, 是什么: "", 一句话判断: repo.desc };
    }
  }
}

// 汇总当日趋势
async function themes(repos, notes) {
  const list = repos.map((r, i) => `${i + 1}. ${r.repo} (+${r.today}/天) —— ${notes[i]?.是什么 ?? ""}`).join("\n");
  try {
    return await askJSON(
      "用中文总结这批 GitHub 热门项目反映出的趋势和可抄作业的机会。\n"
      + "硬性规则：不要写上面列表里没有的具体数字、倍数、百分比；需要举例就用项目名。\n"
      + '输出 JSON，字段固定为：{"信号":["3-5条，每条说明一个可利用的趋势信号"],"可抄作业":["3-5条具体的、能动手做的小项目 idea"]}',
      `今天 GitHub ${since} 榜：\n${list}`,
      0.5,
    );
  } catch {
    return null;
  }
}

let repos = await (async () => {
  try {
    return await scrape();
  } catch (e) {
    process.stderr.write(`[日榜] HTML 抓取失败，改用搜索 API 兜底：${e.message.slice(0, 80)}\n`);
    const fallback = await searchFallback();
    fallback.forEach((r) => { r.fromFallback = true; });
    return fallback;
  }
})();
for (const r of repos) Object.assign(r, await meta(r.repo).catch(() => ({})));
// 新锐门槛：首次发布超 2 周的主榜仓库剔除，dedupeAndFill 会用 fresh 的 searchFallback 补回原数量
const targetCount = Math.max(repos.length, 10);
repos = repos.filter((r) => hasToday(r) || !r.created || new Date(r.created).getTime() >= Date.now() - FRESH_MS);
// 老仓库直接不收：创建超过 180 天的不进主榜，避免每天都是同一批常青树
repos = repos.filter((r) => !r.created || new Date(r.created).getTime() >= Date.now() - OLD_MS);

// 历史仓库（最近 15 天推过的主榜+黑马）持久化在 repos-seen.json：
// 同日重跑会覆盖 daily-*.md/latest.json，daily-*.md 又不含 featured，只扫文件会漏掉已推荐过的仓库
const REPORTS = join(ROOT, "reports");
const REPO_RECENT_DAYS = 15;   // 最近 15 天已推过的不重复（含当天重跑）
let seenRepos = {};
try {
  const a = JSON.parse(readFileSync(join(REPORTS, "repos-seen.json"), "utf8"));
  if (a && typeof a === "object" && !Array.isArray(a)) seenRepos = a;
} catch {}
let prevModelEntries = [];
try {
  const j = JSON.parse(readFileSync(join(REPORTS, "latest.json"), "utf8"));
  prevModelEntries = [...(j.modelReleases || []), ...(j.hfTrendingModels || [])];
  if (/^\d{4}-\d{2}-\d{2}$/.test(j.day || "")) for (const r of [...(j.repos || []), ...(j.featured || [])]) {
    const repo = r?.repo;
    if (repo && (!seenRepos[repo] || seenRepos[repo] < j.day)) seenRepos[repo] = j.day;
  }
} catch {}
const repoCutoff = cnDay(new Date(Date.now() - REPO_RECENT_DAYS * 864e5));
const prev = Object.entries(seenRepos).filter(([, d]) => d >= repoCutoff).map(([repo]) => repo);
const prevSet = new Set(prev);
// 模型推荐过的永久不再推荐（跨天累计，避免隔几天又推同一批模型）
let seenModels = [];
try {
  const a = JSON.parse(readFileSync(join(REPORTS, "models-seen.json"), "utf8"));
  if (Array.isArray(a)) seenModels = a.map(String).filter(Boolean);
} catch {}

repos = await dedupeAndFill(repos, prevSet, targetCount);
for (const r of repos) Object.assign(r, await meta(r.repo).catch(() => ({})));

const notes = [];
if (!HAS_LLM) process.stderr.write("未配置 OPENAI_API_KEY —— 走全文机翻模式\n");
for (const [i, r] of repos.entries()) {
  // 串行：LLM 模式怕撞速率限制；翻译模式怕被 Google 限流
  process.stderr.write(`处理 ${i + 1}/${repos.length} ${r.repo}\n`);
  notes.push(await analyze(r));
}
const sum = HAS_LLM ? await themes(repos, notes).catch(() => null) : null;

// Semantic de-dup: if LLM flags two+ repos as functionally redundant, drop the
// lower-star ones, then top up with fresh fast-growing repos so the count holds.
if (HAS_LLM) {
  try {
    const origCount = repos.length;
    const drop = await llmDedupe(repos, notes);
    if (drop.length) {
      const dropSet = new Set(drop);
      const removed = [];
      for (let i = repos.length - 1; i >= 0; i--) {
        if (dropSet.has(repos[i].repo)) { removed.push([repos[i], notes[i]]); repos.splice(i, 1); notes.splice(i, 1); }
      }
      if (repos.length < origCount) {
        const exclude = new Set([...prevSet, ...repos.map((r) => r.repo), ...removed.map(([r]) => r.repo)]);
        const fill = await searchFallback(exclude, origCount - repos.length).catch(() => []);
        for (const f of fill) {
          if (repos.some((r) => r.repo === f.repo)) continue;
          Object.assign(f, await meta(f.repo).catch(() => ({})));
          repos.push(f);
          notes.push(await analyze(f).catch(() => ({})));
          if (repos.length >= origCount) break;
        }
      }
      // 补不满就把被剔除的放回去：宁可留一个近似仓库，也不让列表缩水
      while (repos.length < origCount && removed.length) {
        const [r, n] = removed.pop();
        if (repos.some((x) => x.repo === r.repo)) continue;
        repos.push(r); notes.push(n);
      }
      process.stderr.write(`[LLM去重] 剔除 ${drop.join("、")}，补齐到 ${repos.length} 个\n`);
    }
  } catch { /* 去重失败不影响主流程 */ }
}

// 「新晋潜力」板块：从0快速增长、还没上日榜的新仓库（放文章最后），同样去重昨天推过的+本批主榜已推的
let featured = await risingRepos(5);
featured = await dedupeAndFill(featured, new Set([...prevSet, ...repos.map((r) => r.repo)]), featured.length);
const featNotes = [];
for (const [i, r] of featured.entries()) {
  process.stderr.write(`值得关注 ${i + 1}/${featured.length} ${r.repo}\n`);
  featNotes.push(await analyze(r).catch(() => null));
}

// ---- 纯计算部分：不需要模型 ----
const day = cnDay();
// 模型发布按 UTC 当天校验：北京时间 04:00 时 UTC 还是前一天，用北京日期会永远查不到当天新建的 HF 仓库
const utcDay = new Date().toISOString().slice(0, 10);
// 名字、仓库、URL 都归一化：只看名字会在推荐了 Qwen4 后又推 ukisai/Swift-Qwen4 这类同底座的微调仓库
const prevModelKeys = new Set();
for (const m of prevModelEntries) {
  for (const s of [m?.model, m?.sourceRepo, m?.openSourceUrl, m?.url]) { const k = normName(s); if (k) prevModelKeys.add(k); }
  const base = hfBaseKey({ id: m?.sourceRepo || m?.openSourceUrl || m?.url || m?.model });
  if (base) prevModelKeys.add(base);
}
for (const s of seenModels) {
  const k = normName(s); if (k) prevModelKeys.add(k);
  const base = hfBaseKey({ id: s }); if (base) prevModelKeys.add(base);
}
const isPrevModel = (m) => [m?.model, m?.sourceRepo, m?.openSourceUrl, m?.url].some((s) => prevModelKeys.has(normName(s)));
const modelReleases = (await scanModelReleases(utcDay).catch((e) => { process.stderr.write(`[大模型发布] 扫描失败：${String(e.message || e).slice(0, 80)} → 跳过\n`); return []; }))
  .filter((m) => !prevModelKeys.has(normName(m.model)));
const coreModelKeys = new Set(modelReleases.map((m) => normName(m.model)));
const hfTrendingModels = (await scanHFTrendingModels(8, prevModelKeys).catch((e) => { process.stderr.write(`[HF热门模型] 扫描失败：${String(e.message || e).slice(0, 80)} → 跳过\n`); return []; }))
  .filter((m) => !isPrevModel(m) && !coreModelKeys.has(normName(m.model)));
normalizeModelFields([...modelReleases, ...hfTrendingModels]);
try {
  const seenSet = new Set(seenModels);
  let changed = false;
  for (const m of [...modelReleases, ...hfTrendingModels]) for (const s of [m?.model, m?.sourceRepo]) {
    const name = String(s || "").trim();
    if (name && !seenSet.has(name)) { seenSet.add(name); changed = true; }
  }
  if (changed) writeFileSync(join(REPORTS, "models-seen.json"), JSON.stringify([...seenSet].sort(), null, 2) + "\n");
} catch {}
try {
  let changed = false;
  for (const r of [...repos, ...featured]) {
    const name = r?.repo;
    if (name && (!seenRepos[name] || seenRepos[name] < day)) { seenRepos[name] = day; changed = true; }
  }
  if (changed) {
    const sorted = Object.fromEntries(Object.entries(seenRepos).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(join(REPORTS, "repos-seen.json"), JSON.stringify(sorted, null, 2) + "\n");
  }
} catch {}
const num = (r) => +(String(r.today ?? "").replace(/,/g, "")) || 0;
const total = repos.reduce((s, r) => s + num(r), 0);
const maxed = repos.filter((r) => num(r) >= 2000);
const fresh = repos.filter((r) => r.created && (new Date(day) - new Date(r.created)) / 864e5 < 90);

// 和昨天比：哪些是新面孔
const newcomers = repos.map((r) => r.repo).filter((n) => !prevSet.has(n));

const stats = [
  `在榜项目 **${repos.length}** 个，今日新增 ★ 合计 **+${total.toLocaleString()}**`,
  fresh.length ? `**${fresh.length}/${repos.length}** 是 90 天内新建的仓库（${fresh.map((r) => r.repo.split("/")[1]).join("、")}）—— 冷启动极快` : "在榜项目全部已存在超过 90 天，没有新项目冒头",
  maxed.length ? `**${maxed.length}** 个项目单日破 2000 ★：${maxed.map((r) => `${r.repo}（+${r.today}）`).join("、")}` : "无单日破 2000 的爆发项目",
  prev.length ? (newcomers.length ? `对比上次榜单，**新面孔 ${newcomers.length}** 个：${newcomers.join("、")}` : "与上次榜单完全一致，无新项目") : "首次生成，下次起会做对比",
  `语言分布：${Object.entries(repos.reduce((m, r) => ((m[r.lang] = (m[r.lang] || 0) + 1), m), {})).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ")}`,
];
// 榜首涨速 vs 尾部：判断是不是马太效应
const sorted = [...repos].sort((a, b) => num(b) - num(a));
const top3 = sorted.slice(0, 3).reduce((s, r) => s + num(r), 0);
if (sorted.length && total > 0) stats.push(`前三名占今日总增量的 **${Math.round((top3 / total) * 100)}%**（${sorted[0].repo} 单个占 ${Math.round((num(sorted[0]) / total) * 100)}%）`);

const L = (arr) => (arr?.length ? arr.map((x) => `- ${x}`).join("\n") : "- 无");
const degraded = !HAS_LLM;
const lines = [
  `# GitHub ${since} 热点 · ${day}`,
  "",
  ...(degraded
    ? [`> 📖 本次走**全文机翻模式**（未配置大模型 key）。下面是各项目 README 的机器翻译版，非人工分析、非模型总结。翻译源：**${activeTranslator.name}**（${Object.entries(translatorStats).map(([k, v]) => `${k} ${v}`).join(" · ") || "无成功记录"}）。代码示例、安装步骤建议回原仓库核对。`, ""]
    : [`> 分析后端：**${LLM.how}**（model: \`${LLM.model}\`）`, ""]),
  "## 一览",
  "",
  "| # | 项目 | 语言 | ⭐ 总量 | 今日新增 | 描述 |",
  "|---|---|---|---|---|---|",
  ...repos.map((r, i) => `| ${i + 1} | [${r.repo}](https://github.com/${r.repo}) | ${r.lang} | ${(r.stars ?? 0).toLocaleString()} | **+${r.today}** | ${(notes[i]?.一句话判断 || r.desc).replace(/\|/g, "\\|")} |`),
  "",
  "## 数据观察",
  "",
  ...stats.map((s) => `- ${s}`),
  "",
];
for (const [i, r] of repos.entries()) {
  const n = notes[i] || {};
  const head = `**${(r.stars ?? 0).toLocaleString()}⭐ · 今日 +${r.today} · ${r.lang}**${r.created ? ` · 创建于 ${r.created}` : ""} · [仓库](https://github.com/${r.repo})`;
  lines.push(`## ${i + 1}. ${r.repo}`, "", head, "");
  if (degraded) {
    lines.push(`**简介**：${n.是什么 || r.desc}`, "");
    if (n.readmeCN) {
      lines.push("### README（机器翻译）", "", n.readmeCN, "");
      if (n.truncated) lines.push("*（README 较长，以上为开头部分的翻译，点击仓库看全文）*", "");
    } else {
      lines.push("*README 翻译失败或为空，点击仓库链接看原文。*", "");
    }
  } else {
    lines.push(
      `**它到底是什么**：${n.是什么 || r.desc}`,
      "",
      `**核心机制**：`, L(n.核心机制), "",
      `**使用场景**：`, L(n.使用场景), "",
      `**需要注意的坑**：`, L(n.坑), "",
    );
  }
}
if (sum) lines.push("## 今日趋势信号", "", L(sum.信号), "", "## 可抄作业的 idea", "", L(sum.可抄作业), "");
if (degraded) {
  lines.push("---", "", "想要真正的深度分析（读 README 后输出「它到底是什么/核心机制/使用场景/坑」）而非机翻？加一个 `OPENAI_API_KEY`。DeepSeek 注册送额度，够用很久：key 填 `OPENAI_API_KEY`，`OPENAI_BASE_URL` 填 `https://api.deepseek.com/v1`。代码无需改动。", "");
}
lines.push("---", `生成于 ${new Date().toISOString()} · [历史报告](https://github.com/${process.env.GITHUB_REPOSITORY || "pephupephu/Github-daily-report"}/tree/main/reports)`);

mkdirSync(join(ROOT, "reports"), { recursive: true });
writeFileSync(join(ROOT, "reports", `${since}-${day}.md`), lines.join("\n"));

// 结构化数据给 article.mjs 用（抓演示链接、生成公众号文章）
writeFileSync(join(ROOT, "reports", "latest.json"), JSON.stringify({
  day,
  since,
  mode: degraded ? "translate" : LLM.how,
  repos: repos.map((r, i) => ({
    repo: r.repo, lang: r.lang, desc: r.desc,
    stars: r.stars ?? 0, today: r.today, forks: r.forks ?? 0,
    created: r.created, license: r.license, topics: r.topics, homepage: r.homepage,
    url: `https://github.com/${r.repo}`,
    summary: notes[i]?.是什么 || "",
    judgment: notes[i]?.一句话判断 || "",
    mechanics: notes[i]?.核心机制 || [],
    scenarios: notes[i]?.使用场景 || [],
    readmeCN: notes[i]?.readmeCN || "",
  })),
  modelReleases,   // 大厂核心大模型：仅当天、已官宣开源、非小版本；无符合则空
  hfTrendingModels,   // HF 今日热门开放模型：同模型模板合并；中文 intro/results/improvement/替代评估
  // 「新晋潜力」板块：从0快速增长、还没上日榜的新仓库（放文章最后）
  featured: featured.map((r, i) => ({
    ...r,
    summary: featNotes[i]?.是什么 || "",
    judgment: featNotes[i]?.一句话判断 || "",
    mechanics: featNotes[i]?.核心机制 || [],
    scenarios: featNotes[i]?.使用场景 || [],
    readmeCN: featNotes[i]?.readmeCN || "",
  })),
}, null, 2));

const idx = join(ROOT, "reports", "README.md");
const row = `- [${since}-${day}](./${since}-${day}.md) — 榜首 ${repos[0]?.repo} (+${repos[0]?.today})\n`;
if (!existsSync(idx)) writeFileSync(idx, `# 报告索引\n\n${row}`);
else appendFileSync(idx, row);

console.log(lines.join("\n"));