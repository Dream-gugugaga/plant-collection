# 生物样本采集 · 小组协作网站

一个给生物兴趣小组用的静态网页 + Supabase 后端 + 植物智（iPlant.cn）爬虫的小工具：

- **进度同步**：同步的只有每个人的采集进度（采集记录、照片元数据、成员）。普通成员登录后能看到所有人采集了多少条、多少种、多少张照片；普通成员页面每天自动刷新一次，也可以点“刷新”按钮手动拉取最新进度（手动刷新冷却 2 分钟，冷却期间按钮显示倒计时并禁用），切换标签页不消耗同步请求。管理员页面通过 Supabase Realtime 订阅云端变化：别人一上传/修改/删除采集记录或照片，云端推送事件，管理员页面自动刷新一次（不是定时轮询），管理员手动刷新无冷却；页面在后台时先记下通知，回到页面再刷新一次。
- **采集记录**：新增 / 编辑 / 删除自己的采集记录（种名、日期、地点、数量、状态、备注），支持多选上传照片（浏览器内自动压缩）。
- **物种百科**：不参与进度同步。每个使用者的浏览器只在自己打开“物种百科”或填写采集记录时按需加载（24 小时内复用本机缓存）；按中文名或拉丁名搜索已收录词条（形态特征、生境分布、用途、科属、俗名、来源链接；抓取时自动去掉标题、拉丁文献引用和分类讨论等冗余内容）；未收录时可“从植物智抓取”（由云端 Edge Function `species-lookup` 经 r.jina.ai 中转抓取并写入共享词条表，手机和电脑都能用）或“手动补录”。
- **数据来源**：植物智 iPlant.cn（中国科学院植物研究所），词条保留来源链接，仅用于学习/科研。

> **在线访问**：<https://dream-gugugaga.github.io/plant-collection/>（GitHub Pages 自动发布 `web/` 目录，推送到 `main` 分支后生效）

---

## 目录结构

```
生物小组作业/
├── web/                          # 静态网页（无需构建，直接托管即可）
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   └── config.js                 # ← 填 Supabase URL 和 anon key
├── supabase/
│   ├── schema.sql                # 建表 + RLS 权限 + 照片存储桶（可重复执行）
│   └── functions/
│       └── species-lookup/
│           └── index.ts          # Edge Function：云端抓取植物智（网页“从植物智抓取”用）
├── crawler/
│   └── crawl.py                  # 植物智爬虫（纯 Python 标准库，无需 pip 安装）
└── README.md
```

---

## 一、配置 Supabase（约 10 分钟）

1. 打开 <https://supabase.com> 注册并新建一个项目（免费版即可），记下项目密码。
2. 进入项目 → 左侧 **SQL Editor** → New query → 把 `supabase/schema.sql` 的全部内容粘贴进去 → Run。
   它会创建 `members / species / collections / photos` 四张表、必要索引、RLS 权限策略、公开的照片存储桶 `sample-photos`，并把 `collections`、`photos` 加入实时通知（Realtime publication）。
   （脚本可重复执行，以后更新了 schema 也可以再跑一遍。**管理员实时刷新需要重新执行一次这个脚本**，或者在 Database → Publications / Replication 里手动把 `collections`、`photos` 两张表加入 `supabase_realtime`。）
3. 左侧 **Authentication → Providers → Email**：
   - 保持 Email 启用；
   - **关闭 “Confirm email”**（必须关，否则首次注册后没有登录态）。
   - 不需要邮箱验证，所以项目设置里的 Site URL 随便填就行。
4. 左侧 **Project Settings → API**（新版在 **Project Settings → API Keys**）：
   - 复制 **Project URL**；
   - 复制 **anon public key**（新版叫 publishable key，`sb_publishable_...` 也可以）。
5. 打开 `web/config.js`，把这两项填进去：

   ```js
   window.APP_CONFIG = {
     SUPABASE_URL: "https://xxxx.supabase.co",
     SUPABASE_ANON_KEY: "eyJhbGciOi... 或 sb_publishable_..."
   };
   ```

   ⚠️ 这里只能填 anon / publishable key，**绝对不要**把 service_role key 写进网页。

---

## 二、部署 Edge Function（网页内“从植物智抓取”）

网页点“从植物智抓取”时调用云端函数 `species-lookup`：由 Supabase 服务器经 `r.jina.ai` 中转读取植物智的页面 HTML 与科属/形态接口，解析后写入共享 `species` 表并返回给网页，手机、电脑都能直接用，不需要在自己设备上运行任何程序。

> 为什么走 `r.jina.ai`：实测 Supabase 东京机房直连 `iplant.cn` 会一直超时（80 秒左右），而 `r.jina.ai` 在几秒内就能拿到植物智的原始 HTML 和接口 JSON，所以云函数统一通过它中转。如日后 Jina 限额不够，可在 Supabase → Edge Functions → Secrets 里配置 `JINA_API_KEY`（函数已支持读取它，不配也能用）。

**方式 A：Supabase CLI**

```bash
npm install -g supabase
supabase login
supabase link --project-ref <你的项目ref>     # ref 在 Project URL 里，如 xxxx.supabase.co 的 xxxx
supabase functions deploy species-lookup      # 默认需要登录用户调用，函数内也会校验
```

**方式 B：网页控制台**

左侧 **Edge Functions** → Deploy a new function / Create a new function，名字必须叫 `species-lookup`，把 `supabase/functions/species-lookup/index.ts` 的内容贴进去并部署（函数自带环境变量 `SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY`、`SUPABASE_ANON_KEY`，无需手动配置）。

部署后回到网页“物种百科”标签，输入种名点 **从植物智抓取** 即可。

> **抓取超时**：网页点抓取最多等待 35 秒，超时会自动结束并提示“植物智连接超时”，不会一直转圈；云端函数单次请求（经 `r.jina.ai` 中转）上限约 15 秒，页面与科属/形态接口并行请求。正常情况下一次抓取几秒到十几秒完成；如果超过 35 秒才提示超时，可稍后重试、改用“手动补录”，或在本机运行 `crawler/crawl.py`。

> 网页已经不再调用本机 `crawler/crawl.py --serve`；本机爬虫脚本仍可用于本地批量抓取（见第四节）。

---

## 三、运行网页

推荐用本地静态服务器（直接双击 `index.html` 也能用，但个别浏览器对 `file://` 有限制）：

```bash
# 在项目根目录执行
python -m http.server 8000 --directory web
```

然后浏览器打开 <http://localhost:8000>。

正式发布可以把 `web/` 目录部署到任意静态托管（GitHub Pages、Vercel、Netlify、Cloudflare Pages 等），无需构建、无需任何密钥（只有 anon key）。

本项目已配置 GitHub Actions（`.github/workflows/pages.yml`）把 `web/` 自动发布到 GitHub Pages：仓库 Settings → Pages 的 Source 需设为 **GitHub Actions**，之后每次推送 `main` 分支都会自动部署，地址为 <https://dream-gugugaga.github.io/plant-collection/>。

### 登录规则

- **小组名单**：张庭硕、孟想、陈见、马俊光、杨俊、王安，其中 **孟想是管理员**。登录页的姓名改为名单下拉选择，避免填错导致账号不一致；进度总览会把这 6 人全部列出（还没登录/还没上传的显示 0 进度）。
- **先看界面**：还没配 Supabase 时，点击登录按钮下方的 **“先看看界面（演示模式）”** 即可进入完整界面，内置示例成员、采集记录、照片和 4 个物种词条（数据存在浏览器 localStorage，可新增/编辑/删除/手动补录；不联网、不上传）。演示数据和正式数据互不影响。演示模式下：姓名选 **“孟想”** 是管理员视角；选其它姓名（如“张庭硕”）就是普通成员视角，可以预览“别人登录”看到的样子。
- **姓名即身份**：从名单选择姓名 + 小组口令，首次登录会自动创建成员；之后用“同一姓名 + 同一口令”登录。5 位普通成员（张庭硕、陈见、马俊光、杨俊、王安）的账号已按小组口令预先创建好，直接用该口令登录即可。
- 口令至少 6 位。普通成员统一使用**小组口令** `350234`（写在 `web/app.js` 的 `GROUP_CODE` 常量里，以后要换口令改这一处并重新部署网页即可；小组口令必须与管理员专属口令不同）。姓名不同 = 不同账号。
- 登录后右上角显示当前成员，可随时退出切换成员。
- **保持登录**：登录状态保存在本机浏览器，之后重新打开/刷新页面会自动恢复，不用每次重新输入口令；令牌过期会自动续期。只有手动点“退出”、清除浏览器数据或长时间完全未打开导致登录失效时，才需要重新登录。未配置 Supabase 的纯演示环境会记住上次进入的姓名，刷新后自动回到演示界面；已配置 Supabase 时刷新不会自动进入演示模式，而是回到正式登录页，避免和正式数据混在一起。换手机或换浏览器需要重新登录一次。

### 管理员设置（按口令区分身份，登录页不显示管理员入口）

- 管理员登录后，顶部会多出 **“管理员”** 标签：可以查看全部记录、按状态/关键词筛选，并直接修改任意记录的鉴定状态（待鉴定 / 已鉴定 / 已入库）；在“采集记录”里管理员也能直接改每条记录的状态。
- **身份只按口令区分**：所有人用同一个登录框，输入“姓名 + 口令”。提交时页面会先用口令尝试管理员专属账号：
  - 口令是**管理员专属口令** → 自动以管理员身份登录（专属账号固定为 `3344506898@qq.com`）；
  - 否则按“姓名 + 小组口令”登录为普通成员。
  - **管理员专属口令必须和小组口令不同**；如果设成一样，会优先按管理员登录。
- 一次性设置管理员专属账号：在 Supabase 后台 **Authentication → Users → Add user → Create new user**，邮箱填 `3344506898@qq.com`，密码填管理员专属口令（至少 6 位，不要和小组口令相同），勾选自动确认（Auto Confirm User）。然后在 Supabase SQL Editor 把最新的 `supabase/schema.sql` 完整运行一遍（可重复执行）。
- 之后这样登录：在普通登录框里姓名选择 **“孟想”**，口令填**管理员专属口令**，点“进入”即可进入管理员界面。孟想只能用管理员专属口令登录，不会创建普通成员账号。
- **升级旧库**：请把整个 `supabase/schema.sql` 再完整运行一遍（可重复执行），它会补上 `is_admin` 字段、管理员更新策略、`is_admin()` 函数（现在只有专属账号 `3344506898@qq.com` 且 `is_admin = true` 才算管理员）、自动标记管理员账号的触发器、“禁止普通成员修改鉴定状态”的触发器，以及把 `collections`、`photos` 加入 Realtime 实时通知；否则管理员改别人记录时会被 RLS 拒绝，管理员的实时刷新也收不到云端事件。
- **普通成员权限**：登录后顶部“采集记录”标签显示为 **“我的”**，只列出自己上传的记录（进度总览仍会汇总所有人的进度，用于同步）。普通成员可以修改自己记录的**种名**或删除记录，但采集日期/地点/数量/备注/照片在编辑时锁定，**鉴定状态不可修改**（新建记录默认“待鉴定”）；只有管理员能修改鉴定状态。
- 数据库层同样有保护：`collections_status_guard` 触发器会拒绝普通成员在新建或更新时改动 `status`（报错“只有管理员可以修改鉴定状态”），成员也不能自己把 `members.is_admin` 改成 `true`；`is_admin()` 还会检查登录邮箱是否为 `3344506898@qq.com`。
- 演示模式下姓名选 **“孟想”** 登录 = 管理员视角；选其他姓名 = 普通成员视角（可用来预览别人登录后的界面）。

---

## 四、爬虫：本机批量抓取植物智百科

`crawler/crawl.py` 只依赖 Python 标准库（3.8+），不需要 `pip install`，可以把 `crawler/` 目录发给每位成员，各自在自己电脑上运行。

**普通成员（推荐，不需要 service_role 密钥）**：

1. 在项目根目录新建 `.env`（或 `crawler/.env`），内容：

   ```
   SUPABASE_URL=https://xxxx.supabase.co
   SUPABASE_ANON_KEY=eyJhbGciOi...   # 与 web/config.js 里的 anon/publishable key 相同
   ```

   `SUPABASE_ANON_KEY` 本身是公开的；写入 `species` 表时会先用“姓名 + 小组口令”以成员身份登录 Supabase，遵循数据库的 RLS 权限，因此**不要把 service_role key 发给普通成员**。

2. 在项目根目录执行：

   ```bash
   python crawler/crawl.py --dry-run 银杏 桂花    # 只抓取并打印，不写数据库，先试一下
   python crawler/crawl.py 银杏 桂花 --name 你的姓名 --code 350234
   python crawler/crawl.py --missing --name 你的姓名 --code 350234   # 自动抓取采集记录里尚未收录的种名
   python crawler/crawl.py --force --name 你的姓名 --code 350234     # 重新抓取采集记录里出现过的全部种名
   ```

   `--name` / `--code` 也可以换成环境变量 `GROUP_NAME` / `GROUP_CODE`（或写进 `.env` 的 `GROUP_NAME=...`、`GROUP_CODE=...`）。

   管理员（孟想）也可以直接运行 `python crawler/crawl.py 红豆杉 --name 孟想 --code 管理员专属口令`：爬虫会把“孟想”映射到管理员专属账号邮箱 `3344506898@qq.com` 登录（与网页登录逻辑一致）。

**管理员批量（可选）**：在 `.env` 里加 `SUPABASE_SERVICE_ROLE_KEY=...` 后，可不带 `--name`/`--code` 直接运行；该密钥权限很高，**绝对不要**提交到仓库或发给别人。

可选参数：`--limit N` 最多处理 N 个、`--sleep 2` 调整请求间隔（默认 1.5 秒，请勿调太快）。

爬虫会解析：正式中文名与拉丁名、俗名/别名、科/属（中文 + 拉丁）、中国植物志（FRPS）形态描述、产地分布/生境与用途（优先中文 FRPS，缺失时回退 Flora of China 的形态/生境描述），并保存来源链接；抓取时自动去掉标题、拉丁文献引用、分类讨论和栽培变种等冗余内容。别名页（如“桂花”会跳到“木犀”）会自动跟随。

---

## 五、网页功能说明

| 标签 | 内容 |
| --- | --- |
| 进度总览 | 采集记录数 / 涉及物种数 / 照片数 / 参与成员数；每个成员的进度条（记录数、物种数、照片数）；最新动态。普通成员每天自动刷新一次；管理员通过 Supabase Realtime 订阅 `collections` 和 `photos` 表的云端变化，别人一上传或修改状态，云端推送事件后管理员页面自动刷新一次（“各成员采集进度 / 最新动态 / 采集记录 / 管理员列表”都更新），不再每 10 秒轮询；各页的“刷新”按钮普通成员点击后冷却 2 分钟（按钮禁用并显示倒计时），管理员无冷却，用于节省 Supabase 流量配额 |
| 采集记录 | 表单新增记录（种名有下拉联想，若已收录百科会自动填拉丁名）；可多选照片，浏览器压缩到最长边 1600px 的 JPEG 后上传；管理员可按关键词/成员/状态筛选并编辑任意记录；普通成员这里只显示“我的”记录，只能改种名或删除，无鉴定状态修改权 |
| 物种百科 | 按中文名、拉丁名或别名搜索；显示科属、俗名、形态特征、生境分布、用途（如有）、植物智来源链接；未收录时可“从植物智抓取”或“手动补录”。百科词条不随进度同步，只在使用者自己的浏览器打开百科/填表时按需加载（24 小时内复用本机缓存）。点“从植物智抓取”时调用云端 Edge Function `species-lookup` 经 `r.jina.ai` 中转抓取植物智，抓到的词条写入共享 `species` 表并同步到当前设备缓存，手机和电脑都能用 |

**权限模型（RLS）**

- 所有登录成员可读全部采集记录、照片、物种词条、成员列表；
- 采集记录和照片：只能新增、修改、删除**自己**的；管理员可修改任何人的采集记录（用于改鉴定状态）；普通成员不能改 `status`（由 `collections_status_guard` 触发器强制校验，只能由管理员修改，新建默认“待鉴定”）；
- 成员资料：只能改自己的显示名；
- 物种词条：登录成员可新增/修改（便于手动补录）；
- 照片存储桶：公开读，写入/删除仅限自己 `用户ID/` 目录下的文件。

---

## 六、注意事项

- 网站是“组内协作”定位：口令全组共享、账号由姓名生成，**不能**当作正式的身份认证系统；不要把敏感数据放上去。
- 植物智数据版权归原机构所有，抓取间隔别太快，页面已保留来源链接，仅用于学习/科研。
- 免费版 Supabase 有数据库 500MB、存储 1GB 上限；照片压缩后单张约 100–400KB，够小组使用；长期不用会自动暂停项目，登录一次控制台即可恢复。
- 首次运行前先在 SQL Editor 执行 `schema.sql`；若网页提示“数据库表还没有创建”，就是这个原因。
- 更换小组口令 / 踢人目前不支持（Supabase Auth 的密码重置需要邮箱验证，伪邮箱收不到信）；如需重置口令可在 Authentication → Users 里删除该成员账号，再用新口令登录自动重建。
