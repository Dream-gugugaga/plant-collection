/* =====================================================
 * 生物样本采集 · 小组协作 —— 前端逻辑（原生 JS + supabase-js）
 * ===================================================== */
(function () {
  "use strict";

  const PHOTO_BUCKET = "sample-photos";
  const POLL_MS = 24 * 60 * 60 * 1000;      // 兜底自动刷新间隔：每天一次（管理员主要靠云端实时通知）
  const POLL_CHECK_MS = 60 * 1000;          // 检查“是否到每天兜底刷新时间”的本地定时频率（不发请求）
  const MANUAL_COOLDOWN_MS = 2 * 60 * 1000; // 普通成员手动刷新按钮的冷却时间（两分钟）；管理员无冷却
  const SPECIES_CACHE_KEY = "bio_species_cache_v1"; // 百科词条本地缓存（每个浏览器各自保存，不参与进度同步）
  const SPECIES_TTL_MS = 24 * 60 * 60 * 1000;        // 本地百科缓存超过 24 小时后，再次打开百科时自动更新
  const MAX_PHOTO_SIDE = 1600;    // 照片压缩后最长边
  const MAX_PHOTO_COUNT = 12;     // 单次最多上传
  const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
  const EXT_BY_MIME = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

  // 固定小组成员名单（登录时从名单中选择姓名，避免填错导致账号不一致）
  const NAME_ROSTER = ["张庭硕", "孟想", "陈见", "马俊光", "杨俊", "王安"];
  const ADMIN_NAME = "孟想"; // 管理员
  // 管理员身份按“口令”自动区分：登录时先用口令尝试管理员专属账号（3344506898@qq.com），
  // 匹配则进入管理员界面（显示为孟想）；否则按“姓名 + 小组口令”登录为普通成员。
  // 该邮箱需与 supabase/schema.sql 中 public.is_admin() 里的管理员邮箱保持一致。
  const ADMIN_EMAIL = "3344506898@qq.com";
  const ADMIN_DISPLAY_NAME = ADMIN_NAME;
  // 普通成员统一使用的“小组口令”（想换口令改这一处即可；必须与管理员专属口令不同）
  const GROUP_CODE = "350234";

  const $ = (id) => document.getElementById(id);

  let sb = null;
  const state = {
    user: null,
    name: "",
    demo: false,
    demoAdmin: false, // 演示模式下是否为管理员视角
    isAdmin: false,
    currentView: "progress",
    collections: [],
    photos: [],
    species: [],
    members: [],
    photosByCollection: new Map(),
    refreshing: false,
    pollTimer: null,
    tickTimer: null,
    lastLoadedAt: 0,   // 上一次成功加载数据的时间（用于判断是否到了每天一次的自动刷新）
    lastManualAt: 0,   // 上一次手动点“刷新”的时间（用于两分钟冷却）
    speciesLoadedAt: 0, // 本机百科缓存/词条数据的时间
    speciesLoading: null, // 正在按需加载百科词条时的 Promise
    realtimeChannel: null,    // 管理员订阅的云端实时通知频道
    realtimeConnected: false, // 实时通知是否已连接
    realtimeRefreshTimer: null, // 合并短时间内的多条上传事件，只刷新一次
    realtimeDirty: false      // 页面在后台时收到了上传通知，回到页面再刷新
  };

  /* ---------------- 小工具 ---------------- */

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, (ch) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]
    ));
  }

  function normName(v) {
    return String(v || "").trim().replace(/\s+/g, " ");
  }

  function uuid() {
    if (window.crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : ((r & 3) | 8);
      return v.toString(16);
    });
  }

  // 姓名 → 固定伪邮箱（同一姓名永远得到同一个账号，返回 32 位十六进制）
  function cyrb128(str) {
    let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
    for (let i = 0, k; i < str.length; i++) {
      k = str.charCodeAt(i);
      h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
      h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
      h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
      h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
    h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
    h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
    h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
    return [h1 >>> 0, h2 >>> 0, h3 >>> 0, h4 >>> 0];
  }

  function nameToEmail(name) {
    return cyrb128(name).map((n) => n.toString(16).padStart(8, "0")).join("") + "@group.example";
  }

  function isAdminEmail(email) {
    return String(email || "").trim().toLowerCase() === ADMIN_EMAIL;
  }

  function fmtDateTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function todayStr() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  let toastTimer = null;
  function toast(msg, type) {
    const el = $("toast");
    el.textContent = msg;
    el.className = "toast" + (type ? " " + type : "");
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, type === "error" ? 6000 : 2800);
  }

  function friendlyError(err) {
    const raw = (err && (err.message || err.error_description || err.details || err.hint)) || String(err || "未知错误");
    if (/Invalid login credentials/i.test(raw)) return "姓名或小组口令不正确";
    if (/Email not confirmed/i.test(raw)) return "邮箱未验证：请到 Supabase 后台 Authentication → Providers → Email 关闭 Confirm email 后重试";
    if (/User already registered/i.test(raw)) return "该姓名已注册，请确认小组口令是否正确";
    if (/Failed to fetch|NetworkError|Load failed|fetch failed/i.test(raw)) return "网络连接失败，请检查网络或 Supabase 项目是否正常";
    if (/Could not find the table|relation .* does not exist|schema cache/i.test(raw)) return "数据库表还没有创建，请先在 Supabase SQL Editor 运行 supabase/schema.sql";
    if (/Bucket not found/i.test(raw)) return "照片存储桶未创建，请先运行 supabase/schema.sql";
    if (/row-level security|permission denied/i.test(raw)) return "没有权限执行此操作（RLS 拒绝）。请确认已登录且已运行最新的 schema.sql";
    return raw;
  }

  function photoUrl(path) {
    if (!path || !sb) return "";
    const { data } = sb.storage.from(PHOTO_BUCKET).getPublicUrl(path);
    return data ? data.publicUrl : "";
  }

  /* ---------------- 演示模式（无需 Supabase，数据存 localStorage） ---------------- */

  const DEMO_KEY = "bio_demo_v1";


  function demoImg(label, from, to) {
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240">` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/>` +
      `</linearGradient></defs>` +
      `<rect width="320" height="240" fill="url(#g)"/>` +
      `<ellipse cx="160" cy="126" rx="80" ry="34" fill="rgba(255,255,255,.30)" transform="rotate(-28 160 126)"/>` +
      `<ellipse cx="160" cy="126" rx="70" ry="27" fill="rgba(255,255,255,.20)" transform="rotate(32 160 126)"/>` +
      `<text x="160" y="222" font-size="17" font-family="sans-serif" fill="rgba(255,255,255,.95)" text-anchor="middle">${label}</text>` +
      `</svg>`;
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  function demoSeed() {
    const now = Date.now();
    const iso = (daysAgo) => new Date(now - daysAgo * 86400000).toISOString();
    const me = state.name || "我";

    const species = [
      {
        id: "demo-s1", spid: 1001, name_cn: "银杏", name_latin: "Ginkgo biloba",
        aliases: ["白果", "公孙树"], family_cn: "银杏科", family_latin: "Ginkgoaceae",
        genus_cn: "银杏属", genus_latin: "Ginkgo",
        morphology: "乔木，高可达 30 余米，胸径可达 1 米以上。树皮灰褐色，纵裂。叶扇形，有长柄，淡绿色，多数二叉状平列脉，先端常 2 裂。雌雄异株，球花单生于短枝顶端；种子核果状，椭圆形至近球形，成熟时黄色或橙黄色，外种皮肉质。",
        habitat: "中国特有孑遗植物，野生植株稀少；各地广泛栽培，常见于庭院、行道树及寺庙。喜光，深根性，对气候土壤适应性强。",
        source_url: "https://www.iplant.cn/info/Ginkgo%20biloba", fetched_at: iso(6)
      },
      {
        id: "demo-s2", spid: 1002, name_cn: "木犀", name_latin: "Osmanthus fragrans",
        aliases: ["桂花", "木樨", "岩桂"], family_cn: "木樨科", family_latin: "Oleaceae",
        genus_cn: "木犀属", genus_latin: "Osmanthus",
        morphology: "常绿乔木或灌木，高 3–5 米，最高可达 18 米。树皮灰褐色，小枝黄褐色，无毛。叶片革质，椭圆形至长椭圆形，先端渐尖，基部楔形，全缘或上半部有细锯齿，侧脉 6–8 对。花序簇生于叶腋，花小，黄白色至橙红色，极芳香。",
        habitat: "原产中国西南部，现长江流域及以南各地广泛栽培；喜温暖湿润气候，喜光，不耐寒，对土壤要求不严。",
        source_url: "https://www.iplant.cn/info/Osmanthus%20fragrans", fetched_at: iso(6)
      },
      {
        id: "demo-s3", spid: 1003, name_cn: "樟", name_latin: "Camphora officinarum",
        aliases: ["香樟", "樟树", "木樟"], family_cn: "樟科", family_latin: "Lauraceae",
        genus_cn: "樟属", genus_latin: "Camphora",
        morphology: "常绿大乔木，高可达 30 米，树冠广卵形。树皮灰褐色，纵裂。叶互生，卵圆状椭圆形，薄革质，具离基三出脉，脉腋有腺窝，揉碎有樟脑香气。圆锥花序腋生，花小，绿白色。核果近球形，成熟时紫黑色。",
        habitat: "中国南方及台湾、西南地区常见，多为栽培或野生于山地疏林；喜温暖湿润，耐水湿，是南方重要行道树与用材树种。",
        source_url: "https://www.iplant.cn/info/Camphora%20officinarum", fetched_at: iso(6)
      },
      {
        id: "demo-s4", spid: 1004, name_cn: "蒲公英", name_latin: "Taraxacum mongolicum",
        aliases: ["婆婆丁", "黄花地丁"], family_cn: "菊科", family_latin: "Asteraceae",
        genus_cn: "蒲公英属", genus_latin: "Taraxacum",
        morphology: "多年生草本，高 10–25 厘米。根圆柱状，黑褐色。叶基生，莲座状排列，倒披针形或长圆状倒披针形，羽状深裂。花葶数条，头状花序单生，全部为黄色舌状花。瘦果长椭圆形，褐色，冠毛白色，状如绒球。",
        habitat: "广布于中国各地，生于路旁、田野、草地、山坡；喜光、耐旱、耐寒，对土壤要求不严。",
        source_url: "https://www.iplant.cn/info/Taraxacum%20mongolicum", fetched_at: iso(6)
      }
    ];

    const members = [
      { id: "demo-m1", display_name: "李敏", role: "member", is_admin: false, created_at: iso(10) },
      { id: "demo-m2", display_name: "王强", role: "member", is_admin: false, created_at: iso(9) },
      { id: "demo-m3", display_name: "周婷", role: "member", is_admin: false, created_at: iso(8) },
      { id: "demo-me", display_name: me, role: "member", is_admin: !!state.demoAdmin, created_at: iso(7) }
    ];

    const collections = [
      { id: "demo-c1", user_id: "demo-m1", collector_name: "李敏", species_name: "银杏", species_latin: "Ginkgo biloba", collected_at: todayStr(), location: "校园东门", quantity: 2, status: "已鉴定", notes: "雌株，种子已近成熟，外种皮有异味。", created_at: iso(0.1), updated_at: iso(0.1) },
      { id: "demo-c2", user_id: "demo-me", collector_name: me, species_name: "蒲公英", species_latin: "Taraxacum mongolicum", collected_at: todayStr(), location: "操场东侧草坪", quantity: 4, status: "待鉴定", notes: "头状花序黄色，部分已结绒球。", created_at: iso(0.3), updated_at: iso(0.3) },
      { id: "demo-c3", user_id: "demo-m2", collector_name: "王强", species_name: "桂花", species_latin: null, collected_at: todayStr(), location: "图书馆前", quantity: 1, status: "已入库", notes: "花色金黄，香气浓，压制标本已上交。", created_at: iso(2), updated_at: iso(2) },
      { id: "demo-c4", user_id: "demo-m3", collector_name: "周婷", species_name: "樟", species_latin: "Camphora officinarum", collected_at: todayStr(), location: "后山步道", quantity: 3, status: "已鉴定", notes: "叶片揉碎有明显樟脑味，采集落叶与果实。", created_at: iso(3), updated_at: iso(3) },
      { id: "demo-c5", user_id: "demo-m1", collector_name: "李敏", species_name: "樟", species_latin: "Camphora officinarum", collected_at: todayStr(), location: "后山", quantity: 1, status: "待鉴定", notes: "", created_at: iso(4), updated_at: iso(4) },
      { id: "demo-c6", user_id: "demo-m2", collector_name: "王强", species_name: "银杏", species_latin: "Ginkgo biloba", collected_at: todayStr(), location: "市植物园", quantity: 2, status: "已入库", notes: "对照标本。", created_at: iso(5), updated_at: iso(5) }
    ];

    const photos = [
      { id: "demo-p1", collection_id: "demo-c1", user_id: "demo-m1", storage_path: "", url: demoImg("银杏 · 种子", "#a7f3d0", "#059669"), created_at: iso(0.1) },
      { id: "demo-p2", collection_id: "demo-c2", user_id: "demo-me", storage_path: "", url: demoImg("蒲公英 · 花序", "#fde68a", "#d97706"), created_at: iso(0.3) },
      { id: "demo-p3", collection_id: "demo-c4", user_id: "demo-m3", storage_path: "", url: demoImg("樟 · 叶片", "#bbf7d0", "#15803d"), created_at: iso(3) }
    ];

    return { collections, photos, species, members };
  }

  function demoLoad() {
    try {
      const raw = localStorage.getItem(DEMO_KEY);
      if (raw) {
        const d = JSON.parse(raw);
        if (d && Array.isArray(d.collections) && Array.isArray(d.photos) && Array.isArray(d.species) && Array.isArray(d.members)) {
          return d;
        }
      }
    } catch (_) { /* ignore */ }
    const d = demoSeed();
    demoSave(d);
    return d;
  }

  function demoSave(d) {
    try {
      localStorage.setItem(DEMO_KEY, JSON.stringify(d));
    } catch (e) {
      console.warn("演示数据保存失败（localStorage 可能已满）", e);
    }
  }

  function fileToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
      reader.readAsDataURL(blob);
    });
  }

  const DEMO_USER_KEY = "bio_demo_user";

  function readDemoUser() {
    try { return localStorage.getItem(DEMO_USER_KEY) || ""; } catch (_) { return ""; }
  }

  async function enterDemo(enteredName) {
    const name = normName(enteredName) || "我";
    try { localStorage.setItem(DEMO_USER_KEY, name); } catch (_) { /* ignore */ }
    state.demo = true;
    state.demoAdmin = name === ADMIN_NAME;
    const asAdmin = state.demoAdmin;
    state.user = { id: "demo-me" };
    state.name = name;

    $("loginView").hidden = true;
    $("mainView").hidden = false;
    $("appError").hidden = true;
    $("currentUser").textContent = "👤 " + name + "（演示）";

    // 把演示数据里“我”的显示名同步为当前输入的姓名
    const d = demoLoad();
    let me = d.members.find((m) => m.id === "demo-me");
    if (!me) {
      me = { id: "demo-me", role: "member", created_at: new Date().toISOString() };
      d.members.push(me);
    }
    me.display_name = name;
    me.is_admin = !!asAdmin; // 演示模式选“孟想”即管理员视角
    for (const c of d.collections) if (c.user_id === "demo-me") c.collector_name = name;
    demoSave(d);

    await loadAll();
    renderAll();
    showView("progress");
    startPolling();
  }

  /* ---------------- 启动与登录 ---------------- */

  function configReady() {
    const cfg = window.APP_CONFIG || {};
    const bad = (v) => !v || /你的|your-|YOUR_|xxxx/i.test(String(v));
    return !bad(cfg.SUPABASE_URL) && !bad(cfg.SUPABASE_ANON_KEY);
  }

  async function init() {
    bindEvents();
    let savedName = "";
    try {
      savedName = localStorage.getItem("bio_name") || "";
      if (savedName) $("loginName").value = savedName;
    } catch (_) { /* ignore */ }

    const demoName = readDemoUser();

    if (!window.supabase || !configReady()) {
      // 之前进过演示模式的话，刷新后直接回到演示，不用重新点
      if (demoName) { await enterDemo(demoName); return; }
      showLoginError("尚未配置 Supabase：可以先点下方“先看看界面（演示模式）”预览全部功能；正式使用请打开 web/config.js，填入 SUPABASE_URL 和 SUPABASE_ANON_KEY（anon / publishable key）。");
      return;
    }
    const cfg = window.APP_CONFIG;
    sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,     // 登录状态保存在本机，刷新/下次打开不用重新登录
        autoRefreshToken: true,   // 自动续期，保持登录
        detectSessionInUrl: true
      }
    });

    sb.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT") {
        showLogin();
      }
    });

    const loginBtn = $("loginBtn");
    loginBtn.disabled = true;
    loginBtn.textContent = "正在恢复登录…";
    try {
      // 先读取本机保存的会话；过期时会自动用 refresh token 续期
      let { data } = await sb.auth.getSession();
      if (!data || !data.session) {
        const refreshed = await sb.auth.refreshSession();
        if (refreshed.data && refreshed.data.session) data = refreshed.data;
      }
      if (data && data.session) {
        await enterApp(data.session, savedName || undefined);
        return;
      }
      // 已配置 Supabase 时不再自动恢复演示模式，避免演示数据和正式数据混在一起
      if (demoName) { try { localStorage.removeItem(DEMO_USER_KEY); } catch (_) { /* ignore */ } }
      loginBtn.disabled = false;
      loginBtn.textContent = "进入";
    } catch (e) {
      console.warn("getSession failed", e);
      showLoginError("自动恢复登录失败：" + friendlyError(e) + "。请重新输入口令登录。");
      loginBtn.disabled = false;
      loginBtn.textContent = "进入";
    }
  }

  function showLoginError(msg) {
    const el = $("loginError");
    el.textContent = msg;
    el.hidden = !msg;
  }

  function showLogin() {
    stopPolling();
    $("loginBtn").disabled = false;
    $("loginBtn").textContent = "进入";
    state.user = null;
    state.name = "";
    state.demo = false;
    state.demoAdmin = false;
    state.isAdmin = false;
    $("tabAdmin").hidden = true;
    state.collections = [];
    state.photos = [];
    state.species = [];
    state.members = [];
    state.photosByCollection = new Map();
    $("mainView").hidden = true;
    $("loginView").hidden = false;
    $("loginCode").value = "";
    $("appError").hidden = true;
    resetCollectionForm();
  }

  // 校验专属管理员账号是否已经完成数据库初始化（members.is_admin = true）
  async function ensureAdminMember(user) {
    const { error: upErr } = await sb.from("members").upsert(
      { id: user.id, display_name: ADMIN_DISPLAY_NAME },
      { onConflict: "id" }
    );
    if (upErr) throw upErr;
    const { data, error } = await sb.from("members").select("is_admin").eq("id", user.id).maybeSingle();
    if (error) throw error;
    return !!(data && data.is_admin === true);
  }

  async function handleLogin(e) {
    e.preventDefault();
    if (!sb) {
      showLoginError("尚未配置 Supabase：可以先点下方“先看看界面（演示模式）”；正式使用请先填写 web/config.js。");
      return;
    }
    const name = normName($("loginName").value);
    const code = $("loginCode").value;
    showLoginError("");
    if (!name) return showLoginError("请输入姓名");
    if (name.length > 24) return showLoginError("姓名太长了（最多 24 个字符）");
    if (code.length < 6) return showLoginError("口令至少 6 位");

    const btn = $("loginBtn");
    btn.disabled = true;
    btn.textContent = "登录中…";

    try {
      // 按口令区分身份：口令匹配管理员专属账号就直接进入管理员界面，
      // 登录页不显示任何管理员入口；普通成员照常输入“姓名 + 小组口令”。
      const adminTry = await sb.auth.signInWithPassword({ email: ADMIN_EMAIL, password: code });
      if (adminTry.data && adminTry.data.session) {
        const ok = await ensureAdminMember(adminTry.data.session.user);
        if (!ok) {
          try { await sb.auth.signOut(); } catch (_) { /* ignore */ }
          throw new Error("管理员账号尚未初始化：请在 Supabase SQL Editor 重新运行最新的 supabase/schema.sql 后再试");
        }
        await enterApp(adminTry.data.session, ADMIN_DISPLAY_NAME);
        return;
      }

      // 孟想是管理员，只能用管理员专属口令登录，不创建普通成员账号
      if (name === ADMIN_NAME) {
        throw new Error("管理员口令不正确，或管理员专属账号尚未在 Supabase 创建（邮箱 3344506898@qq.com）");
      }

      // 普通成员统一使用固定的“小组口令”，防止有人用不同口令注册导致账号密码不一致
      if (code !== GROUP_CODE) {
        throw new Error("小组口令不正确，请向组长确认小组口令。");
      }

      // 成员登录：姓名 + 小组口令（首次使用自动注册）
      const email = nameToEmail(name);
      let { data, error } = await sb.auth.signInWithPassword({ email, password: code });

      if (error || !data || !data.session) {
        const su = await sb.auth.signUp({
          email,
          password: code,
          options: { data: { display_name: name } }
        });
        if (su.error) {
          if (/already|registered|exists/i.test(su.error.message || "")) {
            throw new Error("该姓名已存在，但小组口令不正确。请确认口令（由小组统一设置）。");
          }
          throw su.error;
        }
        if (!su.data || !su.data.session) {
          throw new Error("注册成功但未返回登录状态：请到 Supabase 后台 Authentication → Providers → Email 关闭 “Confirm email” 后重试。");
        }
        data = su.data;
        error = null;
      }

      try { localStorage.setItem("bio_name", name); } catch (_) { /* ignore */ }
      await enterApp(data.session, name);
    } catch (err) {
      showLoginError(friendlyError(err));
    } finally {
      btn.disabled = false;
      btn.textContent = "进入";
    }
  }

  async function handleLogout() {
    try { localStorage.removeItem(DEMO_USER_KEY); } catch (_) { /* ignore */ }
    try { if (sb && !state.demo) await sb.auth.signOut(); } catch (_) { /* ignore */ }
    showLogin();
  }

  async function enterApp(session, enteredName) {
    try { localStorage.removeItem(DEMO_USER_KEY); } catch (_) { /* ignore */ }
    state.user = session.user;
    const dedicatedAdmin = isAdminEmail(session.user.email);
    const metaName = session.user.user_metadata && session.user.user_metadata.display_name;
    state.name = dedicatedAdmin ? ADMIN_DISPLAY_NAME : (enteredName || metaName || (session.user.email || "").split("@")[0]);

    // 保证 members 表有自己这一行（名字以本次输入为准）
    try {
      const { error } = await sb.from("members").upsert(
        { id: state.user.id, display_name: state.name },
        { onConflict: "id" }
      );
      if (error) throw error;
    } catch (e) {
      console.warn("members upsert failed", e);
    }

    $("currentUser").textContent = "👤 " + state.name;
    $("loginView").hidden = true;
    $("mainView").hidden = false;
    $("appError").hidden = true;

    showView("progress");
    try {
      await loadAll();
      renderAll();
    } catch (e) {
      showAppError(e);
    }
    startPolling();
  }

  function showAppError(err) {
    $("appError").textContent = "数据加载失败：" + friendlyError(err);
    $("appError").hidden = false;
  }

  /* ---------------- 数据加载 ---------------- */

  function rebuildPhotoMap() {
    state.photosByCollection = new Map();
    for (const ph of state.photos) {
      if (!state.photosByCollection.has(ph.collection_id)) state.photosByCollection.set(ph.collection_id, []);
      state.photosByCollection.get(ph.collection_id).push(ph);
    }
  }

  /* ---------------- 物种百科：只在每个人自己的浏览器里按需加载和缓存 ----------------
     进度同步只拉“采集记录 / 照片元数据 / 成员”，不拉百科词条（species 表）。
     百科词条由每个使用者的浏览器在自己打开百科或填表时加载一次，存到 localStorage，24 小时内复用本地缓存。 */

  function readSpeciesCache() {
    try {
      const raw = localStorage.getItem(SPECIES_CACHE_KEY);
      if (!raw) return null;
      const d = JSON.parse(raw);
      if (d && Array.isArray(d.list)) return d;
    } catch (_) { /* ignore */ }
    return null;
  }

  function writeSpeciesCache(list) {
    try {
      localStorage.setItem(SPECIES_CACHE_KEY, JSON.stringify({ at: Date.now(), list }));
    } catch (_) {
      console.warn("百科本地缓存写入失败（localStorage 可能已满）");
    }
  }

  function loadSpeciesFromCache() {
    if (state.demo) return;
    if (state.species.length) return; // 内存里已有（可能比缓存新），不覆盖
    const d = readSpeciesCache();
    if (d) {
      state.species = d.list || [];
      state.speciesLoadedAt = d.at || 0;
    }
  }

  function sortSpeciesLocal() {
    state.species.sort((a, b) => String(a.name_cn || "").localeCompare(String(b.name_cn || ""), "zh"));
  }

  // 把一条新抓取/手动补录的词条写进本机内存和本地缓存
  function upsertLocalSpecies(record) {
    if (!record || !record.name_latin) return;
    const idx = state.species.findIndex((s) => s.name_latin === record.name_latin);
    if (idx >= 0) state.species[idx] = { ...state.species[idx], ...record };
    else state.species.push(record);
    sortSpeciesLocal();
    state.speciesLoadedAt = Date.now();
    writeSpeciesCache(state.species);
    renderDatalist();
    renderSpeciesList();
  }

  // 打开“物种百科”/填表时调用：本地缓存没有或已超过 24 小时，才由当前浏览器拉一次词条
  function loadSpeciesLocal(force) {
    if (state.demo || !sb || !state.user) return Promise.resolve();
    const fresh = state.species.length > 0 &&
      Date.now() - (state.speciesLoadedAt || 0) < SPECIES_TTL_MS;
    if (!force && fresh) return Promise.resolve();
    if (state.speciesLoading) return state.speciesLoading;
    state.speciesLoading = (async () => {
      let ok = false;
      try {
        const { data, error } = await sb.from("species")
          .select("*").order("name_cn", { ascending: true }).limit(2000);
        if (error) throw error;
        state.species = data || [];
        state.speciesLoadedAt = Date.now();
        writeSpeciesCache(state.species);
        ok = true;
      } catch (e) {
        console.warn("百科本地加载失败", e);
        if (!state.species.length) toast("百科词条加载失败，请稍后再试（不影响进度同步）", "error");
      } finally {
        state.speciesLoading = null;
        renderDatalist();
        renderSpeciesList();
        if (ok && state.currentView === "species" && $("speciesKeyword").value.trim()) runSpeciesSearch();
      }
    })();
    return state.speciesLoading;
  }

  // 进度同步：只拉采集记录、照片元数据、成员；物种百科不在这里拉
  async function loadAll() {
    if (state.demo) {
      const d = demoLoad();
      state.collections = d.collections;
      state.photos = d.photos;
      state.species = d.species;
      state.members = d.members;
      state.isAdmin = !!state.demoAdmin;
      rebuildPhotoMap();
      state.lastLoadedAt = Date.now();
      return;
    }
    const [c, p, m] = await Promise.all([
      sb.from("collections").select("*").order("created_at", { ascending: false }).limit(2000),
      sb.from("photos").select("*").order("created_at", { ascending: true }).limit(5000),
      sb.from("members").select("*").order("created_at", { ascending: true })
    ]);
    const firstErr = c.error || p.error || m.error;
    if (firstErr) throw firstErr;

    state.collections = c.data || [];
    state.photos = p.data || [];
    state.members = m.data || [];

    const me = state.members.find((x) => x.id === state.user.id);
    // 管理员 = 专属管理员邮箱 + members.is_admin 为 true，两个条件同时满足
    state.isAdmin = !!(me && me.is_admin === true && state.user && isAdminEmail(state.user.email));
    rebuildPhotoMap();
    loadSpeciesFromCache(); // 只用本机缓存，不发请求
    state.lastLoadedAt = Date.now();
  }

  async function refreshData(silent) {
    if ((!sb && !state.demo) || !state.user || state.refreshing) return;
    state.refreshing = true;
    updateRefreshButtons();
    try {
      await loadAll();
      $("appError").hidden = true;
      renderAll();
    } catch (e) {
      if (!silent) showAppError(e);
      else console.warn("refresh failed", e);
    } finally {
      state.refreshing = false;
      updateRefreshButtons();
    }
  }

  // 手动刷新：普通成员点击后进入两分钟冷却；管理员此前改为实时自动刷新，这里不再限制
  function manualRefresh() {
    if ((!sb && !state.demo) || !state.user) return;
    if (state.refreshing) return;
    const left = state.isAdmin ? 0 : MANUAL_COOLDOWN_MS - (Date.now() - state.lastManualAt);
    if (left > 0) {
      toast(`刷新冷却中，请 ${Math.ceil(left / 1000)} 秒后再试`, "info");
      return;
    }
    state.lastManualAt = Date.now();
    updateRefreshButtons();
    refreshData(false);
  }

  // 更新所有“刷新”按钮：刷新中 / 冷却倒计时 / 可点击
  function updateRefreshButtons() {
    const btns = [$("progressRefreshBtn"), $("refreshCollections"), $("adminRefresh")];
    const left = state.isAdmin ? 0 : Math.max(0, MANUAL_COOLDOWN_MS - (Date.now() - state.lastManualAt));
    const secs = Math.ceil(left / 1000);
    btns.forEach((b) => {
      if (!b) return;
      const label = b.dataset.label || "刷新";
      if (state.refreshing) {
        b.disabled = true;
        b.textContent = "刷新中…";
      } else if (left > 0) {
        b.disabled = true;
        b.textContent = `${label}（${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}）`;
      } else {
        b.disabled = false;
        b.textContent = label;
      }
    });
  }

  async function refreshAfterWrite() {
    try {
      await loadAll();
      $("appError").hidden = true;
      renderAll();
    } catch (e) {
      showAppError(e);
    }
  }

  // 兜底自动刷新：所有人都是每天一次（本地检查不发请求）。
  // 管理员另外订阅云端实时通知：别人一上传，Supabase 推送事件，管理员页面立即刷新一次。
  function maybeAutoRefresh() {
    if (!state.user || state.refreshing || document.hidden) return;
    if (Date.now() - (state.lastLoadedAt || 0) < POLL_MS) return;
    refreshData(true);
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(maybeAutoRefresh, POLL_CHECK_MS);
    state.tickTimer = setInterval(updateRefreshButtons, 1000);
    if (state.isAdmin && !state.demo && sb) startRealtime();
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.tickTimer) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
    stopRealtime();
  }

  /* ---------------- 管理员实时刷新：云端有上传/修改事件时更新一次 ---------------- */

  function liveHintText() {
    if (!state.isAdmin) return "每天自动刷新 1 次 · 手动刷新冷却 2 分钟";
    if (state.demo) return "管理员实时刷新（演示模式不连接云端） · 手动刷新无冷却";
    if (state.realtimeConnected) return "管理员实时刷新：云端有新上传/修改时自动更新一次 · 手动刷新无冷却";
    return "管理员实时刷新：正在连接云端通知…（未连接时请点“刷新”）";
  }

  function updateLiveHint() {
    const el = $("progressLiveHint");
    if (el) el.textContent = liveHintText();
  }

  function stopRealtime() {
    if (state.realtimeRefreshTimer) {
      clearTimeout(state.realtimeRefreshTimer);
      state.realtimeRefreshTimer = null;
    }
    if (state.realtimeChannel && sb) {
      try { sb.removeChannel(state.realtimeChannel); } catch (_) { /* ignore */ }
    }
    state.realtimeChannel = null;
    state.realtimeConnected = false;
    state.realtimeDirty = false;
    updateLiveHint();
  }

  function onRealtimeChange() {
    if (!state.user || !state.isAdmin || !state.realtimeConnected) return;
    if (document.hidden) {
      state.realtimeDirty = true; // 页面在后台时先记下来，回到页面再刷新一次
      return;
    }
    if (state.realtimeRefreshTimer) return; // 一次上传会连续产生多条事件（记录 + 多张照片），合并成一次刷新
    state.realtimeRefreshTimer = setTimeout(() => {
      state.realtimeRefreshTimer = null;
      refreshData(true);
    }, 800);
  }

  function startRealtime() {
    stopRealtime();
    if (!sb || state.demo || !state.user || !state.isAdmin || typeof sb.channel !== "function") return;
    state.realtimeChannel = sb
      .channel("admin-progress-" + state.user.id)
      .on("postgres_changes", { event: "*", schema: "public", table: "collections" }, onRealtimeChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "photos" }, onRealtimeChange)
      .subscribe((status) => {
        state.realtimeConnected = status === "SUBSCRIBED";
        updateLiveHint();
      });
  }

  /* ---------------- 视图切换 ---------------- */

  function applyAdminUI() {
    const tab = $("tabAdmin");
    if (tab) tab.hidden = !state.isAdmin;
    const chip = $("currentUser");
    if (chip && state.user) {
      chip.textContent = "👤 " + state.name + (state.isAdmin ? " · 管理员" : "") + (state.demo ? "（演示）" : "");
    }
    // 普通成员：标签显示“我的”，只看到自己上传的记录；没有鉴定状态修改权
    const tabCol = $("tabCollections");
    if (tabCol) tabCol.textContent = state.isAdmin ? "采集记录" : "我的";
    const statusField = $("statusField");
    if (statusField) statusField.hidden = !state.isAdmin;
    const scopeHint = $("myScopeHint");
    if (scopeHint) scopeHint.hidden = state.isAdmin;
    const memberSel = $("filterMember");
    if (memberSel && !state.isAdmin) {
      memberSel.hidden = true;
      memberSel.value = "";
    } else if (memberSel) {
      memberSel.hidden = false;
    }
  }

  function showView(view) {
    if (view === "admin" && !state.isAdmin) view = "progress";
    state.currentView = view;
    applyAdminUI();
    document.querySelectorAll(".tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.view === view);
    });
    ["progress", "collections", "species", "admin"].forEach((v) => {
      $(v + "View").hidden = v !== view;
    });
    // 切换标签页不再刷新进度数据（省流量），只在首次加载、每天一次、或手动点“刷新”时同步采集进度
    if (view === "progress") {
      renderProgress();
    } else if (view === "collections") {
      loadSpeciesFromCache();
      renderDatalist();
      loadSpeciesLocal(); // 本机按需加载百科（用于种名联想/拉丁名匹配），24 小时内直接用本地缓存
      populateMemberFilter();
      renderCollections();
    } else if (view === "species") {
      loadSpeciesFromCache();
      loadSpeciesLocal(); // 百科词条只由当前使用者的浏览器按需加载，不参与进度同步
      renderSpeciesList();
    } else if (view === "admin") {
      renderAdmin();
    }
    updateRefreshButtons();
  }

  function renderAll() {
    if (!state.user) return;
    applyAdminUI();
    populateMemberFilter();
    renderDatalist();
    renderProgress();
    renderCollections();
    renderSpeciesList();
    if (state.isAdmin) renderAdmin();
  }

  /* ---------------- 进度总览 ---------------- */

  function buildMemberStats() {
    const map = new Map();
    const ensure = (id, name) => {
      if (!map.has(id)) {
        map.set(id, { id, name: name || "未知成员", count: 0, species: new Set(), photos: 0, last: null });
      }
      return map.get(id);
    };
    for (const m of state.members) ensure(m.id, m.display_name);
    // 正式模式下把固定名单全部列出：还没登录/还没上传的同学也显示 0 进度
    if (!state.demo) {
      const names = new Set(Array.from(map.values()).map((m) => m.name));
      for (const nm of NAME_ROSTER) {
        if (!names.has(nm)) map.set("roster:" + nm, { id: "roster:" + nm, name: nm, count: 0, species: new Set(), photos: 0, last: null });
      }
    }
    for (const c of state.collections) {
      const m = ensure(c.user_id, c.collector_name);
      m.count += 1;
      if (c.species_name) m.species.add(String(c.species_name).trim().toLowerCase());
      m.photos += (state.photosByCollection.get(c.id) || []).length;
      if (!m.last || c.created_at > m.last) m.last = c.created_at;
    }
    return Array.from(map.values()).sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return String(a.name).localeCompare(String(b.name), "zh-Hans-CN");
    });
  }

  function renderProgress() {
    const el = $("progressView");
    const members = buildMemberStats();
    const speciesSet = new Set();
    for (const c of state.collections) {
      if (c.species_name) speciesSet.add(String(c.species_name).trim().toLowerCase());
    }
    const stats = [
      { num: state.collections.length, label: "采集记录" },
      { num: speciesSet.size, label: "涉及物种" },
      { num: state.photos.length, label: "上传照片" },
      { num: members.length, label: "参与成员" }
    ];

    const maxCount = Math.max(1, ...members.map((m) => m.count));
    const rowsHtml = members.length
      ? members.map((m) => {
          const pct = Math.round((m.count / maxCount) * 100);
          const me = state.user && m.id === state.user.id;
          return `
            <div class="member-row clickable" data-member-id="${esc(m.id)}" title="点击查看 ${esc(m.name)} 上传的记录与照片">
              <div class="member-name" title="${esc(m.name)}">${esc(m.name)}${me ? '<span class="me-tag">我</span>' : ""}</div>
              <div class="bar-track"><div class="bar-fill" style="width:${m.count ? Math.max(pct, 4) : 0}%"></div></div>
              <div class="member-meta">${m.count} 条 · ${m.species.size} 种 · ${m.photos} 张照片 <span class="chev">›</span></div>
            </div>`;
        }).join("")
      : '<div class="empty">还没有成员数据</div>';

    const recent = state.collections.slice(0, 6);
    const recentHtml = recent.length
      ? recent.map((c) => `
          <div class="recent-item clickable" data-member-id="${esc(c.user_id)}" title="点击查看 ${esc(c.collector_name || "该成员")} 上传的记录与照片">
            <span class="who">${esc(c.collector_name || "未知")}</span>
            <span>采集了 <b>${esc(c.species_name)}</b>${c.species_latin ? ` <i>${esc(c.species_latin)}</i>` : ""}${c.location ? " · " + esc(c.location) : ""}</span>
            <span class="when">${esc(fmtDateTime(c.created_at))}</span>
          </div>`).join("")
      : '<div class="empty">还没有采集记录，去“采集记录”标签添加第一条吧</div>';

    el.innerHTML = `
      <div class="stats">
        ${stats.map((s) => `<div class="stat"><div class="num">${s.num}</div><div class="label">${s.label}</div></div>`).join("")}
      </div>
      <div class="card">
        <div class="section-title">
          <h2>各成员采集进度</h2>
        </div>
        ${rowsHtml}
      </div>
      <div class="card">
        <div class="section-title">
          <h2>最新动态</h2>
          <button type="button" class="btn small" id="progressRefreshBtn" data-label="刷新">刷新</button>
        </div>
        <div class="recent-list">${recentHtml}</div>
      </div>`;

    const btn = $("progressRefreshBtn");
    if (btn) btn.addEventListener("click", manualRefresh);

    // 点击成员行 / 最新动态 → 打开该成员上传的记录与照片
    el.querySelectorAll("[data-member-id]").forEach((row) => {
      row.addEventListener("click", () => openMemberModal(row.dataset.memberId));
    });
    updateRefreshButtons();
  }

  /* ---------------- 成员详情弹窗 ---------------- */

  function openMemberModal(userId) {
    const modal = $("memberModal");
    const member = state.members.find((m) => m.id === userId);
    const collections = state.collections.filter((c) => c.user_id === userId);
    let name = (member && member.display_name) || (collections[0] && collections[0].collector_name)
      || (userId.indexOf("roster:") === 0 ? userId.slice(7) : "该成员");

    const photoItems = [];
    for (const c of collections) {
      for (const ph of (state.photosByCollection.get(c.id) || [])) {
        const url = ph.url || photoUrl(ph.storage_path);
        if (url) photoItems.push({ url, species: c.species_name, date: c.collected_at });
      }
    }

    const photosHtml = photoItems.length
      ? `<div class="photo-grid">${photoItems.map((p) => `
          <a class="photo-card" href="${esc(p.url)}" target="_blank" rel="noopener" title="点击查看大图">
            <img src="${esc(p.url)}" loading="lazy" alt="${esc(p.species || "采集照片")}">
            <span>${esc(p.species || "")}${p.date ? " · " + esc(p.date) : ""}</span>
          </a>`).join("")}</div>`
      : '<div class="empty">TA 还没有上传照片</div>';

    const recordsHtml = collections.length
      ? collections.map((c) => {
          const statusCls = c.status === "已入库" ? "stored" : (c.status === "已鉴定" ? "idend" : "pending");
          return `
            <div class="member-record">
              <div class="record-head">
                <span class="record-species">${esc(c.species_name)}</span>
                ${c.species_latin ? `<span class="record-latin">${esc(c.species_latin)}</span>` : ""}
                <span class="badge ${statusCls}">${esc(c.status || "待鉴定")}</span>
              </div>
              <div class="record-meta">
                ${c.collected_at ? `<span>📅 ${esc(c.collected_at)}</span>` : ""}
                ${c.location ? `<span>📍 ${esc(c.location)}</span>` : ""}
                ${c.quantity != null ? `<span>🔢 数量 ${esc(c.quantity)}</span>` : ""}
              </div>
            </div>`;
        }).join("")
      : '<div class="empty">TA 还没有采集记录</div>';

    $("memberModalTitle").textContent = `${name} 上传的记录与照片`;
    $("memberModalBody").innerHTML = `
      <div class="member-modal-summary">共 ${collections.length} 条采集记录 · ${photoItems.length} 张照片</div>
      ${photosHtml}
      <h4>采集记录</h4>
      ${recordsHtml}`;
    modal.hidden = false;
    document.body.classList.add("modal-open");
  }

  function closeMemberModal() {
    $("memberModal").hidden = true;
    document.body.classList.remove("modal-open");
  }

  /* ---------------- 采集记录 ---------------- */

  function populateMemberFilter() {
    const sel = $("filterMember");
    if (!sel) return;
    const current = sel.value;
    const members = buildMemberStats();
    sel.innerHTML = '<option value="">全部成员</option>' +
      members.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join("");
    if (current && Array.from(sel.options).some((o) => o.value === current)) sel.value = current;
  }

  function renderDatalist() {
    const dl = $("speciesDatalist");
    if (!dl) return;
    const names = new Set();
    for (const s of state.species) {
      if (s.name_cn) names.add(s.name_cn);
      if (s.name_latin) names.add(s.name_latin);
    }
    dl.innerHTML = Array.from(names).map((n) => `<option value="${esc(n)}"></option>`).join("");
  }

  function findExactSpecies(text) {
    const q = String(text || "").trim().toLowerCase();
    if (!q) return null;
    return state.species.find((s) =>
      String(s.name_cn || "").toLowerCase() === q ||
      String(s.name_latin || "").toLowerCase() === q ||
      (s.aliases || []).some((a) => String(a || "").toLowerCase() === q)
    ) || null;
  }

  function findSpeciesByLatin(latin) {
    return state.species.find((s) => s.name_latin === latin) || null;
  }

  function getFilteredCollections() {
    const kw = ($("filterKeyword").value || "").trim().toLowerCase();
    const member = $("filterMember").value;
    const status = $("filterStatus").value;
    return state.collections.filter((c) => {
      // 普通成员只能看到自己的记录；管理员可以看到全部
      if (!state.isAdmin && (!state.user || c.user_id !== state.user.id)) return false;
      if (member && c.user_id !== member) return false;
      if (status && c.status !== status) return false;
      if (kw) {
        const hay = [c.species_name, c.species_latin, c.location, c.collector_name, c.notes]
          .filter(Boolean).join(" ").toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }

  const IDENTIFY_STATUSES = ["待鉴定", "已鉴定", "已入库"];

  function statusSelectHtml(c) {
    const cur = c.status || "待鉴定";
    return `<label class="inline-status">鉴定状态
      <select data-admin-status="${esc(c.id)}">
        ${IDENTIFY_STATUSES.map((s) => `<option value="${s}"${s === cur ? " selected" : ""}>${s}</option>`).join("")}
      </select>
    </label>`;
  }

  function recordHtml(c) {
    const photos = state.photosByCollection.get(c.id) || [];
    const statusCls = c.status === "已入库" ? "stored" : (c.status === "已鉴定" ? "idend" : "pending");
    const mine = state.user && c.user_id === state.user.id;

    const meta = [];
    if (c.collected_at) meta.push("📅 " + esc(c.collected_at));
    if (c.location) meta.push("📍 " + esc(c.location));
    if (c.quantity != null) meta.push("🔢 数量 " + esc(c.quantity));
    meta.push("👤 " + esc(c.collector_name || "未知"));

    const photosHtml = photos.length
      ? `<div class="record-photos">${photos.map((ph) => {
          const url = ph.url || photoUrl(ph.storage_path);
          return `
            <div class="photo-wrap">
              <a href="${esc(url)}" target="_blank" rel="noopener" title="点击查看大图">
                <img src="${esc(url)}" loading="lazy" alt="采集照片">
              </a>
              ${state.user && ph.user_id === state.user.id
                ? `<button type="button" class="photo-del" data-action="delete-photo" data-photo-id="${esc(ph.id)}" title="删除照片">×</button>`
                : ""}
            </div>`;
        }).join("")}</div>`
      : "";

    return `
      <div class="record">
        <div class="record-head">
          <span class="record-species">${esc(c.species_name)}</span>
          ${c.species_latin ? `<span class="record-latin">${esc(c.species_latin)}</span>` : ""}
          <span class="badge ${statusCls}">${esc(c.status || "待鉴定")}</span>
        </div>
        <div class="record-meta">${meta.map((x) => `<span>${x}</span>`).join("")}</div>
        ${c.notes ? `<div class="record-notes">${esc(c.notes)}</div>` : ""}
        ${photosHtml}
        ${state.isAdmin ? `<div class="record-admin">${statusSelectHtml(c)}</div>` : ""}
        ${mine ? `
          <div class="record-actions">
            <button type="button" class="btn small" data-action="edit" data-id="${esc(c.id)}">编辑</button>
            <button type="button" class="btn small danger" data-action="delete" data-id="${esc(c.id)}">删除</button>
          </div>` : ""}
      </div>`;
  }

  function renderCollections() {
    const el = $("collectionsList");
    if (!el || !state.user) return;
    // 清掉已不存在的筛选成员
    const memberSel = $("filterMember");
    if (memberSel.value && !Array.from(memberSel.options).some((o) => o.value === memberSel.value)) {
      memberSel.value = "";
    }
    const list = getFilteredCollections();
    el.innerHTML = list.length
      ? list.map(recordHtml).join("")
      : '<div class="empty">还没有符合条件的采集记录</div>';
  }

  /* ---------------- 管理员：鉴定状态管理 ---------------- */

  function renderAdmin() {
    const el = $("adminList");
    if (!el || !state.isAdmin) return;
    const kw = ($("adminKeyword").value || "").trim().toLowerCase();
    const st = $("adminStatusFilter").value;

    const counts = { "待鉴定": 0, "已鉴定": 0, "已入库": 0 };
    for (const c of state.collections) {
      const s = c.status || "待鉴定";
      if (counts[s] != null) counts[s] += 1;
    }
    $("adminStatusSummary").textContent =
      `共 ${state.collections.length} 条记录：待鉴定 ${counts["待鉴定"]} 条 · 已鉴定 ${counts["已鉴定"]} 条 · 已入库 ${counts["已入库"]} 条`;

    const list = state.collections.filter((c) => {
      if (st && (c.status || "待鉴定") !== st) return false;
      if (!kw) return true;
      return [c.species_name, c.species_latin, c.collector_name, c.location, c.notes]
        .filter(Boolean).join(" ").toLowerCase().includes(kw);
    });

    el.innerHTML = list.length
      ? list.map((c) => {
          const statusCls = c.status === "已入库" ? "stored" : (c.status === "已鉴定" ? "idend" : "pending");
          const photoCount = (state.photosByCollection.get(c.id) || []).length;
          return `
            <div class="admin-item clickable" data-member-id="${esc(c.user_id)}" title="点击查看 ${esc(c.collector_name || "该成员")} 上传的照片">
              <div class="admin-item-main">
                <div class="record-head">
                  <span class="record-species">${esc(c.species_name)}</span>
                  ${c.species_latin ? `<span class="record-latin">${esc(c.species_latin)}</span>` : ""}
                  <span class="badge ${statusCls}">${esc(c.status || "待鉴定")}</span>
                </div>
                <div class="record-meta">
                  <span>👤 ${esc(c.collector_name || "未知")}</span>
                  ${c.collected_at ? `<span>📅 ${esc(c.collected_at)}</span>` : ""}
                  ${c.location ? `<span>📍 ${esc(c.location)}</span>` : ""}
                  <span>📷 ${photoCount} 张照片</span>
                </div>
              </div>
              <div class="admin-item-action">${statusSelectHtml(c)}</div>
            </div>`;
        }).join("")
      : '<div class="empty">没有符合条件的记录</div>';
  }

  async function setIdentifyStatus(id, status, selectEl) {
    if (!IDENTIFY_STATUSES.includes(status)) return;
    if (!state.isAdmin) {
      toast("只有管理员可以修改鉴定状态", "error");
      renderAll();
      return;
    }
    const c = state.collections.find((x) => x.id === id);
    if (!c) return;
    if ((c.status || "待鉴定") === status) return;
    if (selectEl) selectEl.disabled = true;

    try {
      if (state.demo) {
        const d = demoLoad();
        const target = d.collections.find((x) => x.id === id);
        if (!target) throw new Error("记录不存在");
        target.status = status;
        target.updated_at = new Date().toISOString();
        demoSave(d);
        await loadAll();
        renderAll();
        toast(`已将“${target.species_name}”的鉴定状态改为“${status}”（演示模式）`, "success");
        return;
      }
      if (!sb) throw new Error("尚未连接后端");
      const { data, error } = await sb
        .from("collections")
        .update({ status, updated_at: new Date().toISOString() })
        .eq("id", id)
        .select("id");
      if (error) throw error;
      if (!data || !data.length) {
        throw new Error("修改未生效：没有权限或记录不存在（请确认已重新运行最新 schema.sql，且当前账号已设为管理员）");
      }
      await refreshAfterWrite();
      toast(`已将“${c.species_name}”的鉴定状态改为“${status}”`, "success");
    } catch (e) {
      toast("修改失败：" + friendlyError(e), "error");
      renderAll(); // 还原下拉框的显示
    } finally {
      if (selectEl && selectEl.isConnected) selectEl.disabled = false;
    }
  }

  function updatePhotoLabel() {
    const n = ($("photoInput").files || []).length;
    const base = $("editId").value ? "追加照片" : "上传照片";
    $("photoLabelText").textContent = n ? `${base} · 已选 ${n} 张` : base;
  }

  function resetCollectionForm() {
    const form = $("collectionForm");
    if (form) form.reset();
    if (!form) return;
    $("editId").value = "";
    $("collectedAt").value = todayStr();
    $("quantity").value = "1";
    $("status").value = "待鉴定";
    // 恢复新增模式下被解锁的字段（普通成员编辑时这些字段会锁定）
    ["collectedAt", "location", "quantity", "notes", "photoInput"].forEach((id) => {
      const el = $(id);
      if (el) el.disabled = false;
    });
    $("photoLabel").classList.remove("is-disabled");
    $("collectionFormTitle").textContent = state.isAdmin ? "新增采集记录" : "新增我的采集记录";
    $("submitCollection").textContent = "保存记录";
    $("cancelEdit").hidden = true;
    updatePhotoLabel();
  }

  function startEdit(id) {
    const c = state.collections.find((x) => x.id === id);
    if (!c) return;
    if (!state.user || c.user_id !== state.user.id) {
      toast("只能编辑自己提交的记录", "error");
      return;
    }
    $("editId").value = c.id;
    $("speciesName").value = c.species_name || "";
    $("collectedAt").value = c.collected_at || todayStr();
    $("location").value = c.location || "";
    $("quantity").value = c.quantity || 1;
    $("status").value = c.status || "待鉴定";
    $("notes").value = c.notes || "";
    $("photoInput").value = "";

    // 普通成员编辑自己的记录：只能改种名（其它字段锁定，鉴定状态由管理员修改）
    const lockOthers = !state.isAdmin;
    ["collectedAt", "location", "quantity", "notes", "photoInput"].forEach((id) => {
      const el = $(id);
      if (el) el.disabled = lockOthers;
    });
    $("photoLabel").classList.toggle("is-disabled", lockOthers);

    $("collectionFormTitle").textContent = lockOthers ? "修改种名（其余内容不可修改）" : "编辑采集记录";
    $("submitCollection").textContent = "保存修改";
    $("cancelEdit").hidden = false;
    updatePhotoLabel();
    showViewKeepingForm();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // 切到采集记录视图但不重建表单
  function showViewKeepingForm() {
    state.currentView = "collections";
    document.querySelectorAll(".tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.view === "collections");
    });
    ["progress", "collections", "species", "admin"].forEach((v) => {
      $(v + "View").hidden = v !== "collections";
    });
    populateMemberFilter();
    renderCollections();
  }

  async function handleCollectionSubmit(e) {
    e.preventDefault();
    if ((!sb && !state.demo) || !state.user) return;

    const editId = $("editId").value;
    const speciesName = $("speciesName").value.trim();
    const collectedAt = $("collectedAt").value;
    const quantity = Math.max(1, Math.min(99999, parseInt($("quantity").value, 10) || 1));
    const editingRecord = editId ? state.collections.find((x) => x.id === editId) : null;
    // 鉴定状态只有管理员能选；普通成员新建默认“待鉴定”，编辑时保持原状态
    const status = state.isAdmin ? $("status").value : ((editingRecord && editingRecord.status) || "待鉴定");
    const location = $("location").value.trim();
    const notes = $("notes").value.trim();
    const files = Array.from($("photoInput").files || []);

    if (!speciesName) return toast("请填写种名", "error");
    if (!collectedAt) return toast("请选择采集日期", "error");
    if (files.length > MAX_PHOTO_COUNT) return toast(`一次最多上传 ${MAX_PHOTO_COUNT} 张照片`, "error");

    const matched = findExactSpecies(speciesName);
    let payload = {
      species_name: speciesName,
      species_latin: matched ? matched.name_latin : null,
      collected_at: collectedAt,
      location: location || null,
      quantity,
      status,
      notes: notes || null,
      updated_at: new Date().toISOString()
    };

    // 普通成员编辑自己的记录：只更新种名相关字段，其它字段与鉴定状态保持原样
    if (editId && !state.isAdmin) {
      if (!editingRecord || editingRecord.user_id !== state.user.id) {
        return toast("只能编辑自己提交的记录", "error");
      }
      payload = {
        species_name: speciesName,
        species_latin: matched ? matched.name_latin : null,
        status: editingRecord.status || "待鉴定",
        updated_at: new Date().toISOString()
      };
    }

    /* ---------- 演示模式：直接写入本地数据 ---------- */
    if (state.demo) {
      try {
        const d = demoLoad();
        const now = new Date().toISOString();
        let id = editId;
        if (editId) {
          const c = d.collections.find((x) => x.id === editId);
          if (!c || c.user_id !== state.user.id) throw new Error("只能编辑自己提交的记录");
          Object.assign(c, payload);
        } else {
          id = "demo-c-" + uuid();
          d.collections.unshift({
            ...payload, id, user_id: state.user.id, collector_name: state.name, created_at: now
          });
        }
        for (const f of files) {
          if (!f.type.startsWith("image/")) throw new Error(`“${f.name}” 不是图片文件`);
          const blob = await compressImage(f, 900, 0.75);
          const url = await fileToDataUrl(blob);
          d.photos.push({
            id: "demo-p-" + uuid(), collection_id: id, user_id: state.user.id,
            storage_path: "", url, created_at: now
          });
        }
        demoSave(d);
        await loadAll();
        renderAll();
        resetCollectionForm();
        toast((editId ? "已保存修改" : "已保存记录") + "（演示模式，数据仅保存在本浏览器）", "success");
      } catch (err) {
        toast("保存失败：" + friendlyError(err), "error");
      }
      return;
    }

    const btn = $("submitCollection");
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = files.length ? "保存并上传照片…" : "保存中…";

    try {
      let id = editId;
      if (editId) {
        const { data, error } = await sb.from("collections")
          .update(payload).eq("id", editId).select("id");
        if (error) throw error;
        if (!data || !data.length) throw new Error("没有权限修改这条记录（只能编辑自己提交的记录）");
      } else {
        const { data, error } = await sb.from("collections")
          .insert({ ...payload, user_id: state.user.id, collector_name: state.name })
          .select("id").single();
        if (error) throw error;
        id = data.id;
      }

      if (files.length) {
        try {
          await uploadPhotos(id, files);
        } catch (ue) {
          toast("记录已保存，但照片上传失败：" + friendlyError(ue), "error");
          resetCollectionForm();
          await refreshAfterWrite();
          return;
        }
      }

      toast(editId ? "已保存修改" : "已保存记录", "success");
      resetCollectionForm();
      await refreshAfterWrite();
    } catch (err) {
      toast("保存失败：" + friendlyError(err), "error");
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  /* ---------------- 照片处理与上传 ---------------- */

  async function compressImage(file, maxSide, quality) {
    // GIF 保留原图（避免动图变静态）
    if (file.type === "image/gif") return file;
    if (typeof createImageBitmap !== "function") return file;
    const side = maxSide || MAX_PHOTO_SIDE;
    const q = quality || 0.82;

    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch (_) {
      return file; // 浏览器无法解码（如某些 HEIC），直接原图上传
    }

    try {
      const w0 = bitmap.width, h0 = bitmap.height;
      const scale = Math.min(1, side / Math.max(w0, h0));
      const w = Math.max(1, Math.round(w0 * scale));
      const h = Math.max(1, Math.round(h0 * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return file;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bitmap, 0, 0, w, h);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", q));
      if (!blob) return file;
      const base = String(file.name || "photo").replace(/\.[^.]+$/, "");
      return new File([blob], base + ".jpg", { type: "image/jpeg" });
    } finally {
      if (bitmap && typeof bitmap.close === "function") bitmap.close();
    }
  }

  async function uploadPhotos(collectionId, files) {
    for (const f of files) {
      if (!f.type.startsWith("image/")) throw new Error(`“${f.name}” 不是图片文件`);
      if (f.size > 30 * 1024 * 1024) throw new Error(`“${f.name}” 太大了（超过 30MB）`);

      const blob = await compressImage(f);
      if (blob.size > MAX_PHOTO_BYTES) throw new Error(`“${f.name}” 压缩后仍超过 8MB`);

      const ext = EXT_BY_MIME[blob.type] || "jpg";
      const path = `${state.user.id}/${collectionId}/${uuid()}.${ext}`;

      const { error: upErr } = await sb.storage.from(PHOTO_BUCKET).upload(path, blob, {
        contentType: blob.type || "image/jpeg",
        upsert: false
      });
      if (upErr) throw upErr;

      const { error: dbErr } = await sb.from("photos").insert({
        collection_id: collectionId,
        user_id: state.user.id,
        storage_path: path
      });
      if (dbErr) {
        try { await sb.storage.from(PHOTO_BUCKET).remove([path]); } catch (_) { /* ignore */ }
        throw dbErr;
      }
    }
  }

  async function deletePhoto(photoId) {
    if ((!sb && !state.demo) || !state.user) return;
    const ph = state.photos.find((p) => p.id === photoId);
    if (!ph || ph.user_id !== state.user.id) return;
    if (!confirm("删除这张照片？")) return;
    if (state.demo) {
      const d = demoLoad();
      d.photos = d.photos.filter((p) => p.id !== photoId);
      demoSave(d);
      await loadAll();
      renderAll();
      toast("照片已删除（演示模式）", "success");
      return;
    }
    try {
      const { data, error } = await sb.from("photos").delete().eq("id", photoId).select("id");
      if (error) throw error;
      if (!data || !data.length) throw new Error("没有权限删除这张照片");
      try { await sb.storage.from(PHOTO_BUCKET).remove([ph.storage_path]); } catch (e) { console.warn("storage remove failed", e); }
      toast("照片已删除", "success");
      await refreshAfterWrite();
    } catch (e) {
      toast("删除失败：" + friendlyError(e), "error");
    }
  }

  async function deleteCollection(id) {
    if ((!sb && !state.demo) || !state.user) return;
    const c = state.collections.find((x) => x.id === id);
    if (!c || c.user_id !== state.user.id) return;
    if (!confirm(`确定删除这条采集记录及其照片吗？\n${c.species_name}`)) return;
    if (state.demo) {
      const d = demoLoad();
      d.collections = d.collections.filter((x) => x.id !== id);
      d.photos = d.photos.filter((p) => p.collection_id !== id);
      demoSave(d);
      if ($("editId").value === id) resetCollectionForm();
      await loadAll();
      renderAll();
      toast("记录已删除（演示模式）", "success");
      return;
    }
    try {
      const photos = state.photosByCollection.get(id) || [];
      const { data, error } = await sb.from("collections").delete().eq("id", id).select("id");
      if (error) throw error;
      if (!data || !data.length) throw new Error("没有权限删除这条记录");
      const paths = photos.map((p) => p.storage_path).filter(Boolean);
      if (paths.length) {
        try { await sb.storage.from(PHOTO_BUCKET).remove(paths); } catch (e) { console.warn("storage remove failed", e); }
      }
      if ($("editId").value === id) resetCollectionForm();
      toast("记录已删除", "success");
      await refreshAfterWrite();
    } catch (e) {
      toast("删除失败：" + friendlyError(e), "error");
    }
  }

  /* ---------------- 物种百科 ---------------- */

  function speciesCardHtml(s) {
    // 显示格式：科名 + 拉丁文科名（第一行），拉丁文种名 + 种加词（第二行）
    const family = [s.family_cn, s.family_latin].filter(Boolean).join(" ");
    return `
      <button type="button" class="species-card" data-latin="${esc(s.name_latin)}" title="${esc(s.name_cn || "")}">
        ${family ? `<div class="fa">${esc(family)}</div>` : ""}
        <div class="la">${esc(s.name_latin || s.name_cn || "")}</div>
      </button>`;
  }

  function renderSpeciesList() {
    const el = $("speciesList");
    if (!el) return;
    $("speciesCount").textContent = `（${state.species.length} 种）`;
    const loading = !state.species.length && !!state.speciesLoading;
    el.innerHTML = state.species.length
      ? state.species.map(speciesCardHtml).join("")
      : `<div class="empty" style="grid-column:1/-1">${loading ? "正在加载百科词条…" : "还没有收录物种。运行爬虫 batch 模式，或在上面搜索后点击“从植物智抓取 / 手动补录”。"}</div>`;
  }

  async function copyTextToClipboard(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) { /* fall through to execCommand */ }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      ta.style.top = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch (_) {
      return false;
    }
  }

  function showSpeciesDetail(sp) {
    const el = $("speciesDetail");
    if (!sp) { el.innerHTML = ""; return; }

    const alias = (sp.aliases || []).filter(Boolean).join("、");
    const uses = sp.raw && sp.raw.frps_uses ? String(sp.raw.frps_uses) : "";
    const taxonomy = [];
    if (sp.family_cn || sp.family_latin) taxonomy.push(`科：${[sp.family_cn, sp.family_latin].filter(Boolean).join(" ")}`);
    if (sp.genus_cn || sp.genus_latin) taxonomy.push(`属：${[sp.genus_cn, sp.genus_latin].filter(Boolean).join(" ")}`);
    const sourceUrl = sp.source_url || `https://www.iplant.cn/info/${encodeURIComponent(sp.name_latin || sp.name_cn || "")}`;

    el.innerHTML = `
      <div class="species-detail">
        <div class="title-row">
          <span class="cn">${esc(sp.name_cn || "（暂无中文名）")}</span>
          <span class="la">${esc(sp.name_latin || "")}</span>
          <button type="button" class="copy-species-btn" data-copy-cn="${esc(sp.name_cn || "")}" data-copy-latin="${esc(sp.name_latin || "")}" title="复制中文种名和拉丁名" aria-label="复制中文种名和拉丁名">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
          </button>
        </div>
        ${taxonomy.length ? `<div class="taxonomy">${taxonomy.map((t) => `<span class="taxon-chip">${esc(t)}</span>`).join("")}</div>` : ""}
        ${alias ? `<div class="aliases">俗名 / 别名：${esc(alias)}</div>` : ""}
        ${sp.morphology ? `<h4>形态特征</h4><div class="desc">${esc(sp.morphology)}</div>` : ""}
        ${sp.habitat ? `<h4>生境与分布</h4><div class="desc">${esc(sp.habitat)}</div>` : ""}
        ${uses ? `<h4>用途</h4><div class="desc">${esc(uses)}</div>` : ""}
        <div class="source-line">
          来源：<a href="${esc(sourceUrl)}" target="_blank" rel="noopener">${esc(sourceUrl)}</a>
          ${sp.fetched_at ? ` · 抓取时间：${esc(fmtDateTime(sp.fetched_at))}` : ""}
        </div>
      </div>`;
  }

  function showSpeciesNotFound(q) {
    $("speciesDetail").innerHTML = `
      <div class="species-detail">
        <p style="margin-top:0">还没有收录“<b>${esc(q)}</b>”的词条。</p>
        <p class="hint">
          点击上方的“从植物智抓取”：由云端 Edge Function <code>species-lookup</code> 访问植物智抓取，并写入共享词条库，手机和电脑都可以直接使用。
          也可以点“手动补录”，或在本机运行 <code>python crawler/crawl.py --missing --name 你的姓名 --code 小组口令</code> 批量抓取。
        </p>
      </div>`;
  }

  function runSpeciesSearch() {
    const q = $("speciesKeyword").value.trim();
    const el = $("speciesDetail");
    if (!q) { el.innerHTML = ""; return; }
    const ql = q.toLowerCase();

    const exact = findExactSpecies(q);
    if (exact) { showSpeciesDetail(exact); return; }

    const partial = state.species.filter((s) =>
      String(s.name_cn || "").toLowerCase().includes(ql) ||
      String(s.name_latin || "").toLowerCase().includes(ql)
    );
    if (!partial.length) { showSpeciesNotFound(q); return; }
    if (partial.length === 1) { showSpeciesDetail(partial[0]); return; }

    el.innerHTML = `
      <div class="species-detail">
        <p style="margin-top:0">找到 ${partial.length} 个可能匹配的物种，点击查看：</p>
        <div class="species-grid">${partial.map(speciesCardHtml).join("")}</div>
      </div>`;
  }

  function showCrawlerNotFound(q) {
    $("speciesDetail").innerHTML = `
      <div class="species-detail">
        <p style="margin-top:0"><b>没有找到此物种</b></p>
        <p class="hint">植物智中没有检索到“${esc(q)}”，请检查种名是否正确（中文名或拉丁名），也可以稍后重试，或点“手动补录”。</p>
      </div>`;
  }

  function showCrawlerTimeout() {
    $("speciesDetail").innerHTML = `
      <div class="species-detail">
        <p style="margin-top:0"><b>植物智连接超时</b></p>
        <p class="hint">云端暂时连不上植物智，已停止等待。可以稍后再试，或点“手动补录”。</p>
      </div>`;
  }

  async function fetchSpeciesFromIplant() {
    if (state.demo) {
      return toast("当前是演示模式，不联网抓取。正式使用请点右上角“退出”，用“姓名 + 小组口令”重新登录；也可先点“手动补录”。", "error");
    }
    if (!sb) return;
    const q = $("speciesKeyword").value.trim();
    if (!q) return toast("请先在输入框填写种名（中文名或拉丁名）", "error");

    const btn = $("speciesFetchBtn");
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "抓取中…";
    try {
      // 云端 Edge Function 抓取植物智，并写入共享 species 表后返回词条
      // 最多等待 35 秒（云端经 r.jina.ai 中转抓取需要数秒），超时立即结束等待并提示，避免按钮一直转圈
      let timer = null;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("植物智连接超时")), 35000);
      });
      let res;
      try {
        res = await Promise.race([
          sb.functions.invoke("species-lookup", { body: { query: q } }),
          timeoutPromise,
        ]);
      } finally {
        clearTimeout(timer);
      }
      let data = res.data;
      const error = res.error;
      // 函数返回非 2xx 时，错误响应体在 error.context 里，读出来以便识别“没找到”
      if (error && error.context && typeof error.context.json === "function") {
        try {
          const body = await error.context.clone().json();
          if (body) data = body;
        } catch (_) { /* ignore */ }
      }
      if (data && (data.notFound === true || /没有找到此物种|植物智上未找到/.test(String(data.error || "")))) {
        showCrawlerNotFound(q);
        toast("没有找到此物种", "error");
        return;
      }
      if (error) throw error;
      if (!data || data.error) throw new Error((data && data.error) || "没有找到此物种");
      if (!data.name_latin) throw new Error("没有找到此物种");

      // 同步更新当前设备缓存并显示，不重新拉进度数据
      upsertLocalSpecies(data);
      const sp = findSpeciesByLatin(data.name_latin) || data;
      $("speciesKeyword").value = sp.name_cn || q;
      renderAll();
      showSpeciesDetail(sp);
      toast("已从植物智抓取并收录", "success");
    } catch (e) {
      const raw = (e && e.message) || String(e);
      let msg;
      if (/没有找到此物种|植物智上未找到|未找到/.test(raw)) {
        showCrawlerNotFound(q);
        msg = "没有找到此物种";
      } else if (/超时|TimeoutError|Signal timed out|TIMEOUT/i.test(raw)) {
        showCrawlerTimeout();
        msg = "植物智连接超时，已停止等待。请稍后再试，或点“手动补录”。";
      } else if (/Failed to send|FunctionsHttpError|non-2xx|not found/i.test(raw)) {
        msg = "抓取失败：请确认已部署 species-lookup Edge Function 且项目配置正确。也可以点“手动补录”。";
      } else msg = friendlyError(e);
      toast(msg, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  function openManualSpeciesForm() {
    const q = $("speciesKeyword").value.trim();
    $("speciesManualCard").hidden = false;
    $("speciesManualForm").reset();
    if (q) {
      // 拉丁名含空格大概率是拉丁名，否则当中文名
      if (/^[A-Za-z][A-Za-z.\s×-]*$/.test(q) && q.includes(" ")) $("spNameLatin").value = q;
      else $("spNameCn").value = q;
    }
    $("spNameCn").focus();
    $("speciesManualCard").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function handleManualSpeciesSubmit(e) {
    e.preventDefault();
    if (!state.user) return;
    const nameCn = $("spNameCn").value.trim();
    const nameLatin = $("spNameLatin").value.trim();
    if (!nameCn || !nameLatin) return toast("中文名和拉丁名必填", "error");

    if (state.demo) {
      const d = demoLoad();
      const idx = d.species.findIndex((s) => s.name_latin === nameLatin);
      const payload = {
        name_cn: nameCn,
        name_latin: nameLatin,
        family_cn: $("spFamilyCn").value.trim() || null,
        genus_cn: $("spGenusCn").value.trim() || null,
        morphology: $("spMorphology").value.trim() || null,
        habitat: $("spHabitat").value.trim() || null,
        fetched_at: new Date().toISOString()
      };
      if (idx >= 0) d.species[idx] = { ...d.species[idx], ...payload };
      else d.species.push({ ...payload, aliases: [], id: "demo-s-" + uuid(), source_url: "" });
      demoSave(d);
      await loadAll();
      renderAll();
      const sp = findSpeciesByLatin(nameLatin);
      if (sp) {
        $("speciesKeyword").value = sp.name_cn || nameLatin;
        showSpeciesDetail(sp);
      }
      $("speciesManualCard").hidden = true;
      toast("词条已保存（演示模式）", "success");
      return;
    }
    if (!sb) return;

    const payload = {
      name_cn: nameCn,
      name_latin: nameLatin,
      family_cn: $("spFamilyCn").value.trim() || null,
      genus_cn: $("spGenusCn").value.trim() || null,
      morphology: $("spMorphology").value.trim() || null,
      habitat: $("spHabitat").value.trim() || null,
      fetched_at: new Date().toISOString()
    };

    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const { data, error } = await sb.from("species")
        .upsert(payload, { onConflict: "name_latin" })
        .select("*").single();
      if (error) throw error;
      upsertLocalSpecies(data || payload);
      renderAll();
      const sp = findSpeciesByLatin(nameLatin) || data || payload;
      if (sp) {
        $("speciesKeyword").value = sp.name_cn || nameLatin;
        showSpeciesDetail(sp);
      }
      $("speciesManualCard").hidden = true;
      toast("词条已保存", "success");
    } catch (err) {
      toast("保存失败：" + friendlyError(err), "error");
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------------- 事件绑定 ---------------- */

  function bindEvents() {
    $("loginForm").addEventListener("submit", handleLogin);
    $("logoutBtn").addEventListener("click", handleLogout);

    // 成员详情弹窗
    $("memberModalClose").addEventListener("click", closeMemberModal);
    $("memberModal").addEventListener("click", (e) => {
      if (e.target === $("memberModal")) closeMemberModal();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !$("memberModal").hidden) closeMemberModal();
    });
    $("demoBtn").addEventListener("click", () => {
      showLoginError("");
      enterDemo($("loginName").value);
    });

    $("tabs").addEventListener("click", (e) => {
      const tab = e.target.closest(".tab");
      if (!tab) return;
      showView(tab.dataset.view);
    });

    // 采集记录表单
    $("collectionForm").addEventListener("submit", handleCollectionSubmit);
    $("cancelEdit").addEventListener("click", () => {
      resetCollectionForm();
      renderCollections();
    });
    $("photoInput").addEventListener("change", updatePhotoLabel);
    $("refreshCollections").addEventListener("click", manualRefresh);

    ["filterKeyword", "filterStatus"].forEach((id) => {
      $(id).addEventListener("input", renderCollections);
      $(id).addEventListener("change", renderCollections);
    });
    $("filterMember").addEventListener("change", renderCollections);

    $("collectionsList").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-action]");
      if (!btn) return;
      const action = btn.dataset.action;
      if (action === "edit") startEdit(btn.dataset.id);
      else if (action === "delete") deleteCollection(btn.dataset.id);
      else if (action === "delete-photo") deletePhoto(btn.dataset.photoId);
    });

    // 管理员：在采集记录里直接改鉴定状态
    $("collectionsList").addEventListener("change", (e) => {
      const sel = e.target.closest("[data-admin-status]");
      if (!sel) return;
      setIdentifyStatus(sel.dataset.adminStatus, sel.value, sel);
    });

    // 管理员界面
    $("adminList").addEventListener("change", (e) => {
      const sel = e.target.closest("[data-admin-status]");
      if (!sel) return;
      setIdentifyStatus(sel.dataset.adminStatus, sel.value, sel);
    });
    $("adminList").addEventListener("click", (e) => {
      if (e.target.closest("select, label, button")) return;
      const item = e.target.closest(".admin-item[data-member-id]");
      if (item) openMemberModal(item.dataset.memberId);
    });
    $("adminKeyword").addEventListener("input", renderAdmin);
    $("adminStatusFilter").addEventListener("change", renderAdmin);
    $("adminRefresh").addEventListener("click", manualRefresh);

    // 物种百科
    $("speciesDetail").addEventListener("click", async (e) => {
      const btn = e.target.closest(".copy-species-btn");
      if (!btn) return;
      const text = [btn.dataset.copyCn, btn.dataset.copyLatin].filter(Boolean).join(" ");
      if (!text) return;
      const ok = await copyTextToClipboard(text);
      toast(ok ? `已复制：${text}` : "复制失败，请长按文字手动复制", ok ? "success" : "error");
    });
    $("speciesSearchBtn").addEventListener("click", runSpeciesSearch);
    $("speciesKeyword").addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); runSpeciesSearch(); }
    });
    $("speciesFetchBtn").addEventListener("click", fetchSpeciesFromIplant);
    $("speciesManualToggle").addEventListener("click", openManualSpeciesForm);
    $("speciesManualCancel").addEventListener("click", () => { $("speciesManualCard").hidden = true; });
    $("speciesManualForm").addEventListener("submit", handleManualSpeciesSubmit);

    $("speciesView").addEventListener("click", (e) => {
      const card = e.target.closest(".species-card");
      if (!card) return;
      const latin = card.dataset.latin || "";
      const sp = state.species.find((s) => s.name_latin === latin);
      if (!sp) return;
      $("speciesKeyword").value = sp.name_cn || sp.name_latin || "";
      showSpeciesDetail(sp);
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

    // 页面重新可见时：管理员若在后台收到过上传通知，立即刷新一次；否则只检查是否已过每天一次的兜底刷新时间
    document.addEventListener("visibilitychange", () => {
      if (document.hidden || !state.user) return;
      if (state.realtimeDirty) {
        state.realtimeDirty = false;
        refreshData(true);
        return;
      }
      maybeAutoRefresh();
    });

    // 兜底：表单里的日期默认今天
    $("collectedAt").value = todayStr();
    updatePhotoLabel();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
