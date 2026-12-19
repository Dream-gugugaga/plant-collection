#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
植物智（iPlant）物种百科爬虫 —— 仅用 Python 标准库。

用法（在项目根目录执行）：
  python crawler/crawl.py --serve                   # 启动本机抓取服务（127.0.0.1:8765），网页“从植物智抓取”按钮会自动调用
  python crawler/crawl.py 银杏 桂花                 # 抓取指定种名/拉丁名
  python crawler/crawl.py --missing --name 张三 --code 小组口令   # 以成员身份登录，抓取采集记录里尚未收录的种名
  python crawler/crawl.py --force                   # 重新抓取采集记录里出现过的全部种名
  python crawler/crawl.py --dry-run 银杏            # 只抓取并打印，不写数据库

环境变量（可写在项目根目录或 crawler/ 下的 .env 文件里）：
  SUPABASE_URL              例如 https://xxxx.supabase.co
  SUPABASE_ANON_KEY         与网页 web/config.js 里相同的 anon/publishable key（成员本地使用，可公开）
  SUPABASE_SERVICE_ROLE_KEY 可选：管理员批量运行时使用（切勿发给普通成员或提交到仓库）
  不配置 SERVICE_ROLE_KEY 时，用 --name 姓名 --code 小组口令（或 GROUP_NAME / GROUP_CODE）以成员身份登录，
  写入 species 表时遵循 Supabase RLS 权限。

说明：
  - --serve 模式不需要任何 Supabase 密钥，只在本机抓取植物智并返回 JSON，由浏览器用当前登录会话写入数据库。
  - 抓取间隔默认 1.5 秒，请勿调得太快，避免给植物智造成压力。
  - 数据来源：植物智 iPlant.cn（中国科学院植物研究所），仅供学习/科研使用，页面会保留来源链接。
"""

import argparse
import html as html_lib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = os.environ.get("IPLANT_BASE", "http://www.iplant.cn").rstrip("/")
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"
)
HEADERS = {"User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9", "Accept": "text/html,application/json,*/*"}


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------

def load_dotenv():
    """读取项目根目录或 crawler/ 下的 .env（不覆盖已存在的环境变量）。"""
    here = os.path.dirname(os.path.abspath(__file__))
    for path in (os.path.join(os.path.dirname(here), ".env"), os.path.join(here, ".env")):
        if not os.path.isfile(path):
            continue
        try:
            with open(path, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    k, v = line.split("=", 1)
                    k, v = k.strip(), v.strip().strip('"').strip("'")
                    if k and k not in os.environ:
                        os.environ[k] = v
        except OSError:
            pass


def log(*args):
    print(*args, file=sys.stderr, flush=True)


def encode_url(url):
    """把 URL 里未编码的空格、中文等转义，保留已有的查询参数。"""
    parts = urllib.parse.urlsplit(url)
    path = urllib.parse.quote(urllib.parse.unquote(parts.path), safe="/:@-._~!$&'()*+,;=")
    query = urllib.parse.quote(urllib.parse.unquote(parts.query), safe="=&%/:?@-._~!$'()*+,;")
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, path, query, ""))


def http_get(url, timeout=25, retries=2):
    """GET 一个地址，返回 (最终 URL, 文本)。失败自动重试。"""
    last_err = None
    url = encode_url(url)
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                charset = resp.headers.get_content_charset() or "utf-8"
                text = raw.decode(charset, "replace")
                return resp.geturl(), text
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return url, ""
            last_err = e
        except Exception as e:  # noqa: BLE001
            last_err = e
        if attempt < retries:
            time.sleep(1.0 + attempt)
    raise RuntimeError(f"请求失败 {url}: {last_err}")


def http_get_json(url, timeout=25, retries=2):
    _, text = http_get(url, timeout=timeout, retries=retries)
    text = text.strip().lstrip("\ufeff")
    if not text:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def html_to_text(fragment):
    """把 HTML 片段转成干净的多行纯文本。"""
    if not fragment:
        return ""
    s = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", "", fragment)
    s = re.sub(r"(?i)<br\s*/?>", "\n", s)
    s = re.sub(r"(?i)</(p|div|li|tr|h[1-6])>", "\n", s)
    s = re.sub(r"(?s)<[^>]+>", "", s)
    s = html_lib.unescape(s)
    s = s.replace("\xa0", " ").replace("\r", "")
    lines = [re.sub(r"[ \t\u3000]+", " ", ln).strip() for ln in s.split("\n")]
    lines = [ln for ln in lines if ln]
    return "\n".join(lines).strip()


def decode_escaped(s):
    """处理 '&nbsp;' 之类的残留实体（html.unescape 之后再清一次）。"""
    return html_lib.unescape(s or "").replace("\xa0", " ").strip()


# ---------------------------------------------------------------------------
# 植物智页面解析
# ---------------------------------------------------------------------------

def _find(pattern, text, flags=0, default=""):
    m = re.search(pattern, text, flags)
    return m.group(1).strip() if m else default


def parse_info_page(html, page_url):
    """解析 /info/<名称> 页面。返回基础字段字典。"""
    spid = _find(r'var\s+spno\s*=\s*"(\d+)"', html)
    if not spid:
        spid = _find(r"spid=(\d+)", html)

    # sptitlel 是页面上的正式拉丁名；输入不存在时页面会把查询词回显到 latin2，
    # 所以只有在页面确实是物种页（有 spno）时才退而用 latin2。
    latin = _find(r'id="sptitlel"[^>]*>([^<]+)<', html)
    if not latin and spid:
        latin = _find(r'var\s+latin2\s*=\s*"([^"]*)"', html)
    latin = decode_escaped(latin)
    cn = decode_escaped(_find(r'class="infocname"[^>]*>([^<]+)<', html))
    if not cn:
        title = _find(r"(?s)<title>\s*(.*?)\s*\|", html)
        cn = title.split(" ")[0] if title else ""

    aliases = []
    m = re.search(r"俗名：((?:<a[^>]*>[^<]*</a>[、\s]*)+)", html)
    if m:
        aliases = [decode_escaped(x) for x in re.findall(r'<a[^>]*>([^<]+)</a>', m.group(1))]
    aliases = [a for a in aliases if a]

    # 页面上的“您是否要找”候选（当输入是别名、页面本身没有拉丁名时使用）
    suggestions = []
    m = re.search(r"您是否要找：\s*(.*?)</div>", html, re.S)
    if m:
        for href, txt in re.findall(r"<a\s+href=['\"]([^'\"]+)['\"][^>]*>([^<]+)</a>", m.group(1)):
            suggestions.append((urllib.parse.urljoin(page_url, href), decode_escaped(txt)))

    return {
        "name_cn": cn,
        "name_latin": latin,
        "spid": spid or None,
        "aliases": aliases,
        "suggestions": suggestions,
        "url": page_url,
    }


def clean_frps(fragment):
    """从 frpsdesc 的 HTML 块中挑出中文形态、分布/生境、用途，过滤标题、拉丁文献引用和分类讨论。"""
    if not fragment:
        return "", "", ""
    parts = re.split(r"(?=<(?:p|div)\b)", str(fragment), flags=re.I)
    morph, habitat, uses = [], [], []
    started = False
    for frag in parts:
        t = html_to_text(frag)
        if len(t) < 8:
            continue
        if re.search(r"栽培变种|cv\.|栽培品种", t):
            break
        cjk = len(re.findall(r"[\u4e00-\u9fff]", t))
        if cjk < 8:
            continue
        latin_letters = len(re.findall(r"[A-Za-z]", t))
        if latin_letters > cjk * 2:
            continue  # 拉丁文献引用
        if "。" not in t and len(t) < 120 and ("图版" in t or "（" in t or len(t) < 80):
            continue  # 标题
        if re.search(r"本种|文献|根据目前|原描述|考证", t):
            continue  # 分类讨论
        if re.search(r"(^|[。；])\s*(产|原产|分布|生于|生长|海拔|我国|本种|栽培区|广泛生于)|分布于|原产于|生于海拔|生长于", t):
            habitat.append(t)
            started = True
            continue
        if re.search(r"药用|供药|入药|用材|材用|食用|供食用|香料|园林|绿化|观赏|纤维|油料|饲料|杀虫|肥料|可作|用途|供建筑|家具", t):
            uses.append(t)
            started = True
            continue
        if not started:
            morph.append(t)
            started = True
    return "\n".join(morph).strip(), "\n".join(habitat).strip(), "\n".join(uses).strip()


def scrape_species(query, sleep=1.5):
    """抓取一个种名的完整信息。查不到返回 None。"""
    name = query.strip()
    if not name:
        return None
    url = f"{BASE}/info/{urllib.parse.quote(name, safe='')}"
    final_url, html = http_get(url)
    if not html or len(html) < 1500 or "iPlant" not in html:
        return None

    info = parse_info_page(html, final_url)

    # 页面不完整时（例如 桂花 -> 木犀、木樟 -> 樟 这类别名/异名页），
    # 跟随页面上的“您是否要找”候选再解析一次。
    hops = 0
    while (not info["name_latin"] or not info["spid"]) and info["suggestions"] and hops < 2:
        next_url, _ = info["suggestions"][0]
        hops += 1
        final_url, html = http_get(next_url)
        if not html or len(html) < 1500:
            return None
        info = parse_info_page(html, final_url)
    if not info["name_latin"] or not info["name_cn"] or not info["spid"]:
        return None

    latin = info["name_latin"]
    spid = info["spid"]
    time.sleep(sleep)

    family_cn = family_latin = genus_cn = genus_latin = ""
    if spid:
        cls = http_get_json(f"{BASE}/ashx/getclasssys.ashx?spid={spid}") or {}
        family_cn = decode_escaped(cls.get("famctxt", ""))
        family_latin = decode_escaped(cls.get("faml", ""))
        genus_cn = decode_escaped(cls.get("genctxt", ""))
        genus_latin = decode_escaped(cls.get("genl", ""))
        time.sleep(sleep)

    # 中国植物志（FRPS）形态描述
    frps = http_get_json(f"{BASE}/ashx/getfrps.ashx?key={urllib.parse.quote(latin)}") or {}
    frps_morph, frps_habitat, frps_uses = clean_frps(frps.get("frpsdesc", ""))
    morphology = frps_morph
    frps_volume = html_to_text(frps.get("frpslink", ""))
    time.sleep(sleep)

    # Flora of China（FOC）生境/分布、备用英文形态描述
    foc = http_get_json(f"{BASE}/ashx/getfoc.ashx?key={urllib.parse.quote(latin)}") or {}
    habitat = frps_habitat or html_to_text(foc.get("habait", ""))
    if not morphology:
        morphology = html_to_text(foc.get("Description", ""))
    time.sleep(sleep)

    aliases = list(dict.fromkeys(info["aliases"]))
    # 把用户输入的查询名也记入别名，便于之后用别名检索到缓存
    if name not in aliases and name not in (info["name_cn"], latin):
        aliases.append(name)

    return {
        "spid": int(spid) if spid and spid.isdigit() else None,
        "name_cn": info["name_cn"][:200],
        "name_latin": latin[:200],
        "aliases": aliases[:30],
        "family_cn": family_cn[:100],
        "family_latin": family_latin[:100],
        "genus_cn": genus_cn[:100],
        "genus_latin": genus_latin[:100],
        "morphology": morphology[:20000],
        "habitat": habitat[:4000],
        "source_url": f"https://www.iplant.cn/info/{urllib.parse.quote(latin)}",
        "raw": {
            "query": name,
            "frps_volume": frps_volume[:300],
            "frps_uses": frps_uses[:3000],
            "foc_volume": html_to_text(foc.get("vol", ""))[:120],
        },
        "fetched_at": datetime.now(timezone.utc).isoformat(),
    }


# ---------------------------------------------------------------------------
# Supabase REST
# ---------------------------------------------------------------------------

class Supabase:
    def __init__(self, url, key, token=None):
        self.url = url.rstrip("/")
        self.key = key
        self.token = token or key

    def _request(self, method, path, payload=None, prefer=None):
        headers = {
            "apikey": self.key,
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        if prefer:
            headers["Prefer"] = prefer
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(f"{self.url}{path}", data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                body = resp.read().decode("utf-8", "replace")
                return json.loads(body) if body.strip() else None
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:500]
            raise RuntimeError(f"Supabase 请求失败 [{e.code}] {method} {path}: {detail}") from None

    def select(self, path):
        return self._request("GET", path) or []

    def upsert_species(self, record):
        # on_conflict=name_latin：同一拉丁名覆盖更新
        return self._request(
            "POST",
            "/rest/v1/species?on_conflict=name_latin",
            payload=record,
            prefer="resolution=merge-duplicates,return=representation",
        )

    def collection_names(self):
        rows = self.select("/rest/v1/collections?select=species_name")
        return [r.get("species_name", "").strip() for r in rows if (r.get("species_name") or "").strip()]

    def species_index(self):
        rows = self.select("/rest/v1/species?select=name_cn,name_latin,aliases")
        keys = set()
        for r in rows:
            for v in [r.get("name_cn"), r.get("name_latin"), *(r.get("aliases") or [])]:
                if v:
                    keys.add(str(v).strip().lower())
        return keys


# ---------------------------------------------------------------------------
# 成员登录（与网页一致的“姓名 → 伪邮箱”算法）
# ---------------------------------------------------------------------------

def _imul(a, b):
    return ((a & 0xFFFFFFFF) * (b & 0xFFFFFFFF)) & 0xFFFFFFFF


def _u32(x):
    return x & 0xFFFFFFFF


def cyrb128(s):
    """与 web/app.js 的 cyrb128 完全一致（JavaScript 32 位整数运算模拟）。"""
    h1, h2, h3, h4 = 1779033703, 3144134277, 1013904242, 2773480762
    for ch in s:
        k = ord(ch)
        h1 = _u32(h2 ^ _imul(h1 ^ k, 597399067))
        h2 = _u32(h3 ^ _imul(h2 ^ k, 2869860233))
        h3 = _u32(h4 ^ _imul(h3 ^ k, 951274213))
        h4 = _u32(h1 ^ _imul(h4 ^ k, 2716044179))
    h1 = _imul(h3 ^ (h1 >> 18), 597399067)
    h2 = _imul(h4 ^ (h2 >> 22), 2869860233)
    h3 = _imul(h1 ^ (h3 >> 17), 951274213)
    h4 = _imul(h2 ^ (h4 >> 19), 2716044179)
    return [_u32(h1), _u32(h2), _u32(h3), _u32(h4)]


def norm_name(name):
    return re.sub(r"\s+", " ", (name or "").strip())


def name_to_email(name):
    return "".join(f"{n:08x}" for n in cyrb128(norm_name(name))) + "@group.example"


ADMIN_NAME = "孟想"
ADMIN_EMAIL = "3344506898@qq.com"


def login_email(name):
    """管理员（孟想）用专属邮箱登录，其他成员用姓名生成的邮箱。"""
    return ADMIN_EMAIL if norm_name(name) == ADMIN_NAME else name_to_email(name)


def sign_in(url, anon_key, name, code):
    """用成员姓名 + 小组口令（或管理员姓名 + 管理员专属口令）登录 Supabase Auth，返回 access_token。"""
    email = login_email(name)
    payload = json.dumps({"email": email, "password": code}).encode("utf-8")
    req = urllib.request.Request(
        f"{url.rstrip('/')}/auth/v1/token?grant_type=password",
        data=payload,
        headers={
            "apikey": anon_key,
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        raise SystemExit(f"成员登录失败（请检查姓名和小组口令）：[{e.code}] {detail}") from None
    token = (data or {}).get("access_token")
    if not token:
        raise SystemExit("成员登录失败：Supabase 没有返回 access_token。")
    return token


def get_supabase(required=True, name="", code=""):
    """有 SERVICE_ROLE_KEY 时用管理员密钥；否则用 ANON_KEY + 成员登录（遵循 RLS）。"""
    load_dotenv()
    url = os.environ.get("SUPABASE_URL", "").strip()
    service_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
    anon_key = os.environ.get("SUPABASE_ANON_KEY", "").strip()
    if not required:
        return None
    if not url:
        raise SystemExit(
            "缺少 SUPABASE_URL。\n"
            "请把它写入项目根目录或 crawler/ 下的 .env 文件（可参考 .env.example）。"
        )
    if service_key:
        return Supabase(url, service_key)
    if not anon_key:
        raise SystemExit(
            "缺少 SUPABASE_ANON_KEY（与网页 web/config.js 里的 anon/publishable key 相同）。\n"
            "也可以由管理员在 .env 里配置 SUPABASE_SERVICE_ROLE_KEY。"
        )
    name = norm_name(name or os.environ.get("GROUP_NAME", ""))
    code = code or os.environ.get("GROUP_CODE", "").strip()
    if not name or not code:
        raise SystemExit(
            "未配置 SUPABASE_SERVICE_ROLE_KEY 时，请用成员身份登录：\n"
            "  python crawler/crawl.py --missing --name 你的姓名 --code 小组口令\n"
            "（也可以设置环境变量 GROUP_NAME / GROUP_CODE）"
        )
    token = sign_in(url, anon_key, name, code)
    return Supabase(url, anon_key, token)


# ---------------------------------------------------------------------------
# 本机抓取服务（--serve）：只监听 127.0.0.1，供网页“从植物智抓取”按钮调用
# ---------------------------------------------------------------------------

LOCAL_SERVICE_NAME = "iplant-local-crawler"


class _LocalScraperHandler(BaseHTTPRequestHandler):
    server_version = "IplantLocalCrawler/1.0"

    def log_message(self, fmt, *args):
        log("[local]", fmt % args)

    def _cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "content-type")
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def _send_json(self, status, body):
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self._cors_headers()
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors_headers()
        self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path in ("/", "/health"):
            self._send_json(200, {"ok": True, "service": LOCAL_SERVICE_NAME})
        else:
            self._send_json(404, {"error": "not found"})

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        if path != "/scrape":
            return self._send_json(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > 10000:
            return self._send_json(400, {"error": "请求体为空或过大"})
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8", "replace"))
            query = str((body or {}).get("query") or "").strip()
        except Exception:
            return self._send_json(400, {"error": "请求 JSON 格式错误"})
        if not query:
            return self._send_json(400, {"error": "query 不能为空"})
        if len(query) > 100:
            return self._send_json(400, {"error": "query 太长"})
        try:
            record = scrape_species(query)
        except Exception as e:  # noqa: BLE001
            return self._send_json(500, {"error": f"抓取失败：{e}"})
        if not record:
            return self._send_json(404, {"error": "没有找到此物种", "notFound": True, "query": query})
        self._send_json(200, record)


def serve_local(port=8765):
    httpd = ThreadingHTTPServer(("127.0.0.1", port), _LocalScraperHandler)
    httpd.daemon_threads = True
    log(f"本机植物智抓取服务已启动：http://127.0.0.1:{port} （仅本机可访问，请保持此窗口打开）")
    log("网页上点击“从植物智抓取”时会自动调用它；按 Ctrl+C 停止。")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        log("已停止。")
    finally:
        httpd.server_close()


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser(description="从植物智抓取物种百科并写入 Supabase")
    ap.add_argument("names", nargs="*", help="要抓取的种名或拉丁名，如：银杏 Osmanthus fragrans")
    ap.add_argument("--missing", action="store_true", help="抓取采集记录里尚未收录的种名")
    ap.add_argument("--force", action="store_true", help="重新抓取采集记录里出现过的全部种名")
    ap.add_argument("--limit", type=int, default=0, help="最多抓取多少个种名（0 表示不限）")
    ap.add_argument("--sleep", type=float, default=1.5, help="每次请求之间的间隔秒数（默认 1.5）")
    ap.add_argument("--dry-run", action="store_true", help="只抓取并打印结果，不写数据库")
    ap.add_argument("--serve", action="store_true", help="启动本机抓取服务（仅监听 127.0.0.1，网页“从植物智抓取”按钮会自动调用）")
    ap.add_argument("--port", type=int, default=8765, help="本机抓取服务端口（默认 8765）")
    ap.add_argument("--name", default="", help="成员姓名（未配置 SERVICE_ROLE_KEY 时用于登录 Supabase）")
    ap.add_argument("--code", default="", help="小组口令（成员登录用）")
    args = ap.parse_args()

    if args.serve:
        serve_local(args.port)
        return

    if args.dry_run:
        sb = None
    else:
        sb = get_supabase(required=True, name=args.name, code=args.code)

    targets = [n.strip() for n in args.names if n.strip()]
    if not targets:
        if not sb:
            raise SystemExit("--dry-run 模式下请直接指定种名。")
        if args.missing or args.force:
            names = list(dict.fromkeys(sb.collection_names()))
            known = sb.species_index() if args.missing and not args.force else set()
            targets = [n for n in names if n.strip().lower() not in known]
        else:
            ap.print_help()
            return

    if args.limit and args.limit > 0:
        targets = targets[: args.limit]

    if not targets:
        log("没有需要抓取的种名（采集记录里的种名都已收录）。")
        return

    ok = skipped = failed = 0
    for i, name in enumerate(targets, 1):
        log(f"[{i}/{len(targets)}] 抓取：{name}")
        try:
            record = scrape_species(name, sleep=args.sleep)
            if not record:
                log(f"   未找到物种页，跳过：{name}")
                skipped += 1
                continue
            if args.dry_run:
                print(json.dumps(record, ensure_ascii=False, indent=2))
            else:
                sb.upsert_species(record)
                log(f"   已收录：{record['name_cn']} {record['name_latin']}（科：{record['family_cn'] or '?'}）")
            ok += 1
        except Exception as e:  # noqa: BLE001
            log(f"   失败：{name} —— {e}")
            failed += 1

    log(f"完成：成功 {ok}，未找到 {skipped}，失败 {failed}")


if __name__ == "__main__":
    main()
