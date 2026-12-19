// =====================================================
// Supabase Edge Function: species-lookup
// 作用：网页上点击“从植物智抓取”时，由本函数经 r.jina.ai 中转访问植物智（iPlant.cn），
//       解析物种信息并写入 public.species 表，然后返回该记录。
// 说明：Supabase 东京机房直连 iplant.cn 会超时，所以统一走 r.jina.ai 读取原始 HTML/JSON；
//       可选环境变量 JINA_API_KEY 用于提高 Jina 限额（不配也能用）。
// 请求：POST /functions/v1/species-lookup   { "query": "银杏" }
// 部署：supabase functions deploy species-lookup
// （需要登录用户调用；函数内部用 SERVICE_ROLE_KEY 写库，绕过 RLS）
// =====================================================

const IPLANT_BASE = "http://www.iplant.cn";
const JINA_BASE = "https://r.jina.ai/";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}

async function httpGet(url: string, timeoutMs = 15000): Promise<{ url: string; text: string }> {
  // 植物智页面用 html 原样返回；ashx 接口是 JSON，用 text 原样返回
  const format = url.includes("/ashx/") ? "text" : "html";
  try {
    // 注意：不要给 r.jina.ai 传 User-Agent，否则会被 Cloudflare 直接 403；
    // 只传 X-Return-Format（和可选的 Jina 密钥）最稳。
    const headers: Record<string, string> = {
      "X-Return-Format": format,
      "X-Timeout": "40",
    };
    const jinaKey = Deno.env.get("JINA_API_KEY") || "";
    if (jinaKey) headers["Authorization"] = `Bearer ${jinaKey}`;
    const resp = await fetch(JINA_BASE + url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "follow",
    });
    if (resp.status === 404) return { url, text: "" };
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    let text = await resp.text();
    // Jina 的 text 模式偶尔会给内容包一层 Markdown 代码块，这里去掉围栏
    text = text.replace(/^\s*```(?:json|html|text)?\s*\n?/i, "").replace(/\s*```\s*$/, "");
    return { url, text };
  } catch (e) {
    const timedOut = e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new Error(timedOut ? `植物智连接超时（${Math.round(timeoutMs / 1000)} 秒）` : `请求失败 ${url}: ${e}`);
  }
}

async function httpGetJson(url: string): Promise<Record<string, unknown> | null> {
  const { text } = await httpGet(url);
  const t = text.trim().replace(/^\uFEFF/, "");
  if (!t) return null;
  try {
    // Jina 的 text 模式会把 JSON 字符串里的 \n 等控制字符还原成真实字符，
    // 直接 JSON.parse 会报 Bad control character，这里先把字符串内部的控制字符重新转义
    let inString = false, escaped = false, fixed = "";
    for (const ch of t) {
      if (!inString) {
        if (ch === '"') inString = true;
        fixed += ch;
        continue;
      }
      if (escaped) { fixed += ch; escaped = false; continue; }
      if (ch === "\\") { fixed += ch; escaped = true; continue; }
      if (ch === '"') { inString = false; fixed += ch; continue; }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        fixed += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : "\\u" + code.toString(16).padStart(4, "0");
      } else {
        fixed += ch;
      }
    }
    return JSON.parse(fixed);
  } catch {
    return null;
  }
}

function decodeEntities(s: string): string {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, "&")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/\u00a0/g, " ")
    .trim();
}

function htmlToText(fragment: string): string {
  if (!fragment) return "";
  let s = String(fragment);
  s = s.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  s = s.replace(/\r/g, "");
  const lines = s.split("\n").map((ln) => ln.replace(/[ \t\u3000]+/g, " ").trim()).filter(Boolean);
  return lines.join("\n").trim();
}

function find(pattern: string, text: string, flags = ""): string {
  const m = new RegExp(pattern, flags).exec(text);
  return m && m[1] ? m[1].trim() : "";
}

interface PageInfo {
  name_cn: string;
  name_latin: string;
  spid: string;
  aliases: string[];
  suggestions: Array<{ url: string; text: string }>;
}

function parseInfoPage(html: string, pageUrl: string): PageInfo {
  let spid = find('var\\s+spno\\s*=\\s*"(\\d+)"', html);
  if (!spid) spid = find("spid=(\\d+)", html);

  let latin = find('id="sptitlel"[^>]*>([^<]+)<', html);
  if (!latin && spid) latin = find('var\\s+latin2\\s*=\\s*"([^"]*)"', html);
  latin = decodeEntities(latin);

  let cn = decodeEntities(find('class="infocname"[^>]*>([^<]+)<', html));
  if (!cn) {
    const title = find("<title>\\s*(.*?)\\s*\\|", html, "s");
    cn = title ? title.split(" ")[0] : "";
  }

  let aliases: string[] = [];
  const aliasBlock = find("俗名：((?:<a[^>]*>[^<]*</a>[、\\s]*)+)", html);
  if (aliasBlock) {
    aliases = Array.from(aliasBlock.matchAll(/<a[^>]*>([^<]+)<\/a>/g)).map((m) => decodeEntities(m[1]));
  }
  aliases = aliases.filter(Boolean);

  const suggestions: Array<{ url: string; text: string }> = [];
  const sugBlock = find("您是否要找：\\s*([\\s\\S]*?)</div>", html);
  if (sugBlock) {
    for (const m of sugBlock.matchAll(/<a\s+href=['"]([^'"]+)['"][^>]*>([^<]+)<\/a>/g)) {
      try {
        suggestions.push({ url: new URL(m[1], pageUrl).href, text: decodeEntities(m[2]) });
      } catch {
        /* ignore bad url */
      }
    }
  }

  return { name_cn: cn, name_latin: latin, spid, aliases, suggestions };
}

interface FrpsParts {
  morphology: string;
  habitat: string;
  uses: string;
}

// 植物智 FRPS 的 frpsdesc 是若干段 HTML：标题、拉丁文献引用、形态、分布、用途、栽培变种等。
// 这里按内容特征挑出中文的形态/分布/用途，过滤掉标题、文献引用和分类讨论。
function cleanFrps(fragment: string): FrpsParts {
  const html = String(fragment || "");
  if (!html) return { morphology: "", habitat: "", uses: "" };
  // Jina 的 text 模式已把 HTML 转成纯文本（段落之间是空行），直连时还是 HTML 标签，两种都支持
  const frags = /<(?:p|div)[\s>]/i.test(html)
    ? html.split(/(?=<(?:p|div)[^A-Za-z])/i)
    : html.split(/\n\s*\n/);
  const morph: string[] = [];
  const habitat: string[] = [];
  const uses: string[] = [];
  let started = false;
  for (const frag of frags) {
    const t = htmlToText(frag);
    if (t.length < 8) continue;
    if (/栽培变种|cv[.]|栽培品种/.test(t)) break;
    const cjk = (t.match(/[一-鿿]/g) || []).length;
    if (cjk < 8) continue;
    const latin = (t.match(/[A-Za-z]/g) || []).length;
    if (latin > cjk * 2) continue; // 拉丁文献引用
    if (!t.includes("。") && t.length < 120 && (t.includes("图版") || t.includes("（") || t.length < 80)) continue; // 标题
    if (/本种|文献|根据目前|原描述|考证/.test(t)) continue; // 分类讨论
    if (/(^|[。；])[ ]*(产|原产|分布|生于|生长|海拔|我国|本种|栽培区|广泛生于)|分布于|原产于|生于海拔|生长于/.test(t)) {
      habitat.push(t);
      started = true;
      continue;
    }
    if (/药用|供药|入药|用材|材用|食用|供食用|香料|园林|绿化|观赏|纤维|油料|饲料|杀虫|肥料|可作|用途|供建筑|家具/.test(t)) {
      uses.push(t);
      started = true;
      continue;
    }
    if (!started) {
      morph.push(t);
      started = true;
    }
  }
  return {
    morphology: morph.join("\n").trim(),
    habitat: habitat.join("\n").trim(),
    uses: uses.join("\n").trim(),
  };
}

interface SpeciesRecord {
  spid: number | null;
  name_cn: string;
  name_latin: string;
  aliases: string[];
  family_cn: string;
  family_latin: string;
  genus_cn: string;
  genus_latin: string;
  morphology: string;
  habitat: string;
  source_url: string;
  raw: Record<string, unknown>;
  fetched_at: string;
}

async function scrapeSpecies(query: string): Promise<SpeciesRecord | null> {
  const name = query.trim();
  if (!name) return null;

  let { url: finalUrl, text: html } = await httpGet(`${IPLANT_BASE}/info/${encodeURIComponent(name)}`);
  if (!html || html.length < 1500 || !html.includes("iPlant")) return null;

  let info = parseInfoPage(html, finalUrl);

  // 别名/异名页（如 桂花 → 木犀）：跟随“您是否要找”候选再解析，最多 2 跳
  let hops = 0;
  while ((!info.name_latin || !info.spid) && info.suggestions.length && hops < 2) {
    hops++;
    const next = await httpGet(info.suggestions[0].url);
    finalUrl = next.url;
    html = next.text;
    if (!html || html.length < 1500) return null;
    info = parseInfoPage(html, finalUrl);
  }
  if (!info.name_latin || !info.name_cn || !info.spid) return null;

  const latin = info.name_latin;
  const spid = info.spid;
  let family_cn = "", family_latin = "", genus_cn = "", genus_latin = "";
  // 三个接口并行请求，失败时各自降级为空，避免一个接口卡住整体
  const [clsRes, frpsRes, focRes] = await Promise.allSettled([
    httpGetJson(`${IPLANT_BASE}/ashx/getclasssys.ashx?spid=${spid}`),
    httpGetJson(`${IPLANT_BASE}/ashx/getfrps.ashx?key=${encodeURIComponent(latin)}`),
    httpGetJson(`${IPLANT_BASE}/ashx/getfoc.ashx?key=${encodeURIComponent(latin)}`),
  ]);
  const cls = (clsRes.status === "fulfilled" && clsRes.value) || {};
  family_cn = decodeEntities(String(cls.famctxt || ""));
  family_latin = decodeEntities(String(cls.faml || ""));
  genus_cn = decodeEntities(String(cls.genctxt || ""));
  genus_latin = decodeEntities(String(cls.genl || ""));
  const frps = (frpsRes.status === "fulfilled" && frpsRes.value) || {};
  const frpsParts = cleanFrps(String(frps.frpsdesc || ""));
  const frpsVolume = htmlToText(String(frps.frpslink || ""));
  const foc = (focRes.status === "fulfilled" && focRes.value) || {};
  const habitat = frpsParts.habitat || htmlToText(String(foc.habait || ""));
  const morphology = frpsParts.morphology || htmlToText(String(foc.Description || ""));

  const aliases = Array.from(new Set(info.aliases));
  if (name !== latin && name !== info.name_cn && !aliases.includes(name)) aliases.push(name);

  return {
    spid: /^\d+$/.test(spid) ? Number(spid) : null,
    name_cn: info.name_cn.slice(0, 200),
    name_latin: latin.slice(0, 200),
    aliases: aliases.slice(0, 30),
    family_cn: family_cn.slice(0, 100),
    family_latin: family_latin.slice(0, 100),
    genus_cn: genus_cn.slice(0, 100),
    genus_latin: genus_latin.slice(0, 100),
    morphology: morphology.slice(0, 20000),
    habitat: habitat.slice(0, 4000),
    source_url: `https://www.iplant.cn/info/${encodeURIComponent(latin)}`,
    raw: {
      query: name,
      frps_volume: frpsVolume.slice(0, 300),
      frps_uses: frpsParts.uses.slice(0, 3000),
      foc_volume: htmlToText(String(foc.vol || "")).slice(0, 120),
    },
    fetched_at: new Date().toISOString(),
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "仅支持 POST" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
  if (!supabaseUrl || !serviceKey) return json({ error: "缺少 Supabase 环境变量" }, 500);

  try {
    // 1) 校验调用者已登录
    const authHeader = req.headers.get("Authorization") || "";
    if (!authHeader) return json({ error: "请先登录" }, 401);
    const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { Authorization: authHeader, apikey: anonKey || serviceKey },
    });
    if (!userRes.ok) return json({ error: "登录已失效，请重新登录" }, 401);

    // 2) 解析参数
    let query = "";
    try {
      const body = await req.json();
      query = String((body && body.query) || "").trim();
    } catch {
      /* ignore */
    }
    if (!query) return json({ error: "query 不能为空" }, 400);
    if (query.length > 100) return json({ error: "query 太长" }, 400);

    // 3) 抓取植物智
    const species = await scrapeSpecies(query);
    if (!species) return json({ error: "没有找到此物种", notFound: true, query });

    // 4) 写入 species 表
    const upsert = await fetch(`${supabaseUrl}/rest/v1/species?on_conflict=name_latin`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        Prefer: "resolution=merge-duplicates,return=representation",
      },
      body: JSON.stringify([species]),
    });
    if (!upsert.ok) {
      const detail = await upsert.text();
      return json({ error: `写入数据库失败：${detail.slice(0, 300)}` });
    }
    const rows = await upsert.json();
    return json((rows && rows[0]) || species, 200);
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) });
  }
});
