// 词灵口袋 WordPocket · Cloudflare Pages Functions + D1 云同步接口
// 仓库路径：functions/api/sync.js
// 路由地址：/api/sync
// 需在 Cloudflare Pages -> 设置 -> 绑定 中添加 D1 数据库，变量名设为 DB

let tableReady = false;

async function ensureTable(db) {
  if (tableReady) return;
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS wordpocket_profiles (
      code TEXT PRIMARY KEY,
      pin_hash TEXT NOT NULL,
      child_name TEXT NOT NULL DEFAULT '',
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `).run();
  tableReady = true;
}

async function hashPin(code, pin) {
  const input = `wp_v5:${String(code).toUpperCase()}:${String(pin)}`;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function cleanCode(raw) {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, "")
    .slice(0, 16);
}

function genCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const rand = new Uint32Array(3);
  crypto.getRandomValues(rand);
  const c1 = chars[rand[0] % chars.length];
  const c2 = chars[rand[1] % chars.length];
  const num = 1000 + (rand[2] % 9000);
  return `${c1}${c2}-${num}`;
}

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function parseState(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return {};
  }
}

function buildParentView(row) {
  const st = parseState(row.state_json);
  const stats = st.stats || {};
  const phonics = st.phonics || {};
  const pet = st.pet || {};
  const today = st.today || {};
  const wrongBook = Array.isArray(st.wrongBook) ? st.wrongBook : [];
  const book = st.book || "g6a";
  const masteredBook = (st.masteredWords && st.masteredWords[book]) || {};
  const ebBook = (st.ebbinghaus && st.ebbinghaus[book]) || {};
  const now = Date.now();
  let dueCount = 0;
  for (const k of Object.keys(ebBook)) {
    if (ebBook[k] && ebBook[k].nextAt && ebBook[k].nextAt <= now) dueCount++;
  }
  return {
    ok: true,
    code: row.code,
    childName: row.child_name || "小朋友",
    updatedAt: row.updated_at,
    report: {
      book,
      totalScore: st.totalScore || 0,
      bestRank: st.bestRank || 0,
      masteredCount: Object.keys(masteredBook).length,
      dueCount,
      today,
      pet: {
        adopted: !!pet.adopted,
        type: pet.type || "pichu",
        name: pet.name || "",
        lv: pet.lv || 1,
        exp: pet.exp || 0
      },
      stats: {
        answered: stats.answered || 0,
        correct: stats.correct || 0,
        perUnit: stats.perUnit || {},
        wrongWords: stats.wrongWords || {},
        recent: Array.isArray(stats.recent) ? stats.recent.slice(0, 30) : []
      },
      phonics: {
        n: phonics.n || {}
      },
      wrongBook: wrongBook.slice(0, 60).map((e) => ({
        wordEn: e.wordEn || e.prompt || "",
        wordIpa: e.wordIpa || "",
        wordCn: e.wordCn || e.answer || "",
        unit: e.unit || 1,
        wrongCount: e.wrongCount || 1,
        okStreak: e.okStreak || 0,
        lastWrong: e.lastWrong || 0
      }))
    }
  };
}

export async function onRequest(context) {
  const { request, env } = context;

  try {
    const db = env && env.DB;
    if (!db) {
      return jsonResp(
        { ok: false, error: "未检测到 D1 数据库绑定（请在 Cloudflare Pages 设置中绑定变量名为 DB 的 D1 数据库）" },
        500
      );
    }

    const url = new URL(request.url);

    // GET: 连通性测试（?ping=1）或家长只读查询（?parent=XX-1234）
    if (request.method === "GET") {
      await ensureTable(db);
      if (url.searchParams.get("ping") === "1") {
        await db.prepare("SELECT 1 AS ok").first();
        return jsonResp({ ok: true, status: "connected", backend: "cloudflare-d1" });
      }
      const code = cleanCode(url.searchParams.get("parent"));
      if (!code) {
        return jsonResp({ ok: false, error: "缺少同步码参数" }, 400);
      }
      const row = await db
        .prepare("SELECT code, child_name, state_json, updated_at FROM wordpocket_profiles WHERE code = ?")
        .bind(code)
        .first();
      if (!row) {
        return jsonResp({ ok: false, error: "未找到该孩子的云端记录，请核对链接是否正确" }, 404);
      }
      return jsonResp(buildParentView(row));
    }

    if (request.method !== "POST") {
      return jsonResp({ ok: false, error: "不支持的请求方式" }, 405);
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResp({ ok: false, error: "请求数据格式有误" }, 400);
    }

    const action = body.action;
    await ensureTable(db);

    // 1. 创建新云端档案
    if (action === "create") {
      const pin = String(body.pin || "").trim();
      const childName = String(body.childName || "").trim().slice(0, 16) || "小朋友";
      const state = body.state;
      if (!/^\d{4}$/.test(pin)) {
        return jsonResp({ ok: false, error: "请设置 4 位数字同步口令" }, 400);
      }
      if (!state || typeof state !== "object") {
        return jsonResp({ ok: false, error: "缺少学习进度数据" }, 400);
      }

      let code = "";
      for (let i = 0; i < 6; i++) {
        const cand = genCode();
        const chk = await db
          .prepare("SELECT 1 AS x FROM wordpocket_profiles WHERE code = ?")
          .bind(cand)
          .first();
        if (!chk) {
          code = cand;
          break;
        }
      }
      if (!code) return jsonResp({ ok: false, error: "生成同步码失败，请重试" }, 500);

      const safeState = JSON.parse(JSON.stringify(state));
      if (safeState.stats && Array.isArray(safeState.stats.recent)) {
        safeState.stats.recent = safeState.stats.recent.slice(0, 40);
      }
      const pinHash = await hashPin(code, pin);
      const nowIso = new Date().toISOString();

      await db
        .prepare(
          "INSERT INTO wordpocket_profiles (code, pin_hash, child_name, state_json, updated_at) VALUES (?, ?, ?, ?, ?)"
        )
        .bind(code, pinHash, childName, JSON.stringify(safeState), nowIso)
        .run();

      return jsonResp({
        ok: true,
        code,
        childName,
        updatedAt: nowIso
      });
    }

    // 2. 推送最新进度（孩子端自动静默同步）
    if (action === "push") {
      const code = cleanCode(body.code);
      const pin = String(body.pin || "").trim();
      const childName = body.childName ? String(body.childName).trim().slice(0, 16) : null;
      const state = body.state;
      if (!code || !pin || !state) {
        return jsonResp({ ok: false, error: "参数不完整" }, 400);
      }

      const chk = await db
        .prepare("SELECT pin_hash FROM wordpocket_profiles WHERE code = ?")
        .bind(code)
        .first();
      if (!chk) {
        return jsonResp({ ok: false, error: "云端同步码不存在" }, 404);
      }
      const expectedHash = await hashPin(code, pin);
      if (chk.pin_hash !== expectedHash) {
        return jsonResp({ ok: false, error: "同步口令不正确" }, 403);
      }

      const safeState = JSON.parse(JSON.stringify(state));
      if (safeState.stats && Array.isArray(safeState.stats.recent)) {
        safeState.stats.recent = safeState.stats.recent.slice(0, 40);
      }
      const nowIso = new Date().toISOString();

      await db
        .prepare(
          "UPDATE wordpocket_profiles SET state_json = ?, child_name = COALESCE(?, child_name), updated_at = ? WHERE code = ?"
        )
        .bind(JSON.stringify(safeState), childName, nowIso, code)
        .run();

      return jsonResp({ ok: true, updatedAt: nowIso });
    }

    // 3. 拉取云端进度（换设备登录同步码）
    if (action === "pull") {
      const code = cleanCode(body.code);
      const pin = String(body.pin || "").trim();
      if (!code || !pin) {
        return jsonResp({ ok: false, error: "请输入同步码和 4 位口令" }, 400);
      }

      const row = await db
        .prepare("SELECT code, pin_hash, child_name, state_json, updated_at FROM wordpocket_profiles WHERE code = ?")
        .bind(code)
        .first();
      if (!row) {
        return jsonResp({ ok: false, error: "未找到该同步码，请检查是否输入正确" }, 404);
      }
      const expectedHash = await hashPin(code, pin);
      if (row.pin_hash !== expectedHash) {
        return jsonResp({ ok: false, error: "4 位同步口令不正确" }, 403);
      }

      return jsonResp({
        ok: true,
        code: row.code,
        childName: row.child_name,
        state: parseState(row.state_json),
        updatedAt: row.updated_at
      });
    }

    return jsonResp({ ok: false, error: "未知操作" }, 400);
  } catch (err) {
    console.error("cf sync error:", err);
    return jsonResp(
      { ok: false, error: "云端服务暂时不可用：" + (err && err.message ? err.message : "未知错误") },
      500
    );
  }
}
