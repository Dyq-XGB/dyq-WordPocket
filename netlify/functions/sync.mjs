import crypto from "node:crypto";
import pg from "pg";

const { Pool } = pg;

let pool = null;
let tableReady = false;

function getDbUrl() {
  return (
    process.env.NETLIFY_DB_URL ||
    process.env.NETLIFY_DATABASE_URL ||
    process.env.DATABASE_URL ||
    ""
  );
}

function getPool() {
  if (pool) return pool;
  const connStr = getDbUrl();
  if (!connStr) {
    throw new Error("未检测到数据库连接环境变量（NETLIFY_DB_URL）");
  }
  const isLocal = /localhost|127\.0\.0\.1/i.test(connStr);
  pool = new Pool({
    connectionString: connStr,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 3,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000
  });
  return pool;
}

async function ensureTable(p) {
  if (tableReady) return;
  await p.query(`
    CREATE TABLE IF NOT EXISTS wordpocket_profiles (
      code TEXT PRIMARY KEY,
      pin_hash TEXT NOT NULL,
      child_name TEXT NOT NULL DEFAULT '',
      state_json JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  tableReady = true;
}

function hashPin(code, pin) {
  return crypto
    .createHash("sha256")
    .update(`wp_v5:${String(code).toUpperCase()}:${String(pin)}`)
    .digest("hex");
}

function cleanCode(raw) {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, "")
    .slice(0, 16);
}

function genCode() {
  const num = crypto.randomInt(1000, 9999);
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const c1 = chars[crypto.randomInt(0, chars.length)];
  const c2 = chars[crypto.randomInt(0, chars.length)];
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

function buildParentView(row) {
  const st = row.state_json || {};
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

export default async (req) => {
  try {
    const url = new URL(req.url);

    // GET: 家长只读查询（?parent=XX-1234）或连通性测试（?ping=1）
    if (req.method === "GET") {
      const p = getPool();
      await ensureTable(p);
      if (url.searchParams.get("ping") === "1") {
        await p.query("SELECT 1");
        return jsonResp({ ok: true, status: "connected" });
      }
      const code = cleanCode(url.searchParams.get("parent"));
      if (!code) {
        return jsonResp({ ok: false, error: "缺少同步码参数" }, 400);
      }
      const res = await p.query(
        "SELECT code, child_name, state_json, updated_at FROM wordpocket_profiles WHERE code = $1",
        [code]
      );
      if (!res.rows.length) {
        return jsonResp({ ok: false, error: "未找到该孩子的云端记录，请核对链接是否正确" }, 404);
      }
      return jsonResp(buildParentView(res.rows[0]));
    }

    if (req.method !== "POST") {
      return jsonResp({ ok: false, error: "不支持的请求方式" }, 405);
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResp({ ok: false, error: "请求数据格式有误" }, 400);
    }

    const action = body.action;
    const p = getPool();
    await ensureTable(p);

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
      // 生成不重复的同步码
      let code = "";
      for (let i = 0; i < 6; i++) {
        const cand = genCode();
        const chk = await p.query("SELECT 1 FROM wordpocket_profiles WHERE code = $1", [cand]);
        if (!chk.rows.length) {
          code = cand;
          break;
        }
      }
      if (!code) return jsonResp({ ok: false, error: "生成同步码失败，请重试" }, 500);

      const safeState = JSON.parse(JSON.stringify(state));
      if (safeState.stats && Array.isArray(safeState.stats.recent)) {
        safeState.stats.recent = safeState.stats.recent.slice(0, 40);
      }
      const pinHash = hashPin(code, pin);
      const res = await p.query(
        `INSERT INTO wordpocket_profiles (code, pin_hash, child_name, state_json, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, NOW())
         RETURNING updated_at`,
        [code, pinHash, childName, JSON.stringify(safeState)]
      );
      return jsonResp({
        ok: true,
        code,
        childName,
        updatedAt: res.rows[0].updated_at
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
      const chk = await p.query(
        "SELECT pin_hash FROM wordpocket_profiles WHERE code = $1",
        [code]
      );
      if (!chk.rows.length) {
        return jsonResp({ ok: false, error: "云端同步码不存在" }, 404);
      }
      if (chk.rows[0].pin_hash !== hashPin(code, pin)) {
        return jsonResp({ ok: false, error: "同步口令不正确" }, 403);
      }
      const safeState = JSON.parse(JSON.stringify(state));
      if (safeState.stats && Array.isArray(safeState.stats.recent)) {
        safeState.stats.recent = safeState.stats.recent.slice(0, 40);
      }
      const res = await p.query(
        `UPDATE wordpocket_profiles
         SET state_json = $2::jsonb,
             child_name = COALESCE($3, child_name),
             updated_at = NOW()
         WHERE code = $1
         RETURNING updated_at`,
        [code, JSON.stringify(safeState), childName]
      );
      return jsonResp({ ok: true, updatedAt: res.rows[0].updated_at });
    }

    // 3. 拉取云端进度（换设备登录同步码）
    if (action === "pull") {
      const code = cleanCode(body.code);
      const pin = String(body.pin || "").trim();
      if (!code || !pin) {
        return jsonResp({ ok: false, error: "请输入同步码和 4 位口令" }, 400);
      }
      const res = await p.query(
        "SELECT code, pin_hash, child_name, state_json, updated_at FROM wordpocket_profiles WHERE code = $1",
        [code]
      );
      if (!res.rows.length) {
        return jsonResp({ ok: false, error: "未找到该同步码，请检查是否输入正确" }, 404);
      }
      if (res.rows[0].pin_hash !== hashPin(code, pin)) {
        return jsonResp({ ok: false, error: "4 位同步口令不正确" }, 403);
      }
      return jsonResp({
        ok: true,
        code: res.rows[0].code,
        childName: res.rows[0].child_name,
        state: res.rows[0].state_json,
        updatedAt: res.rows[0].updated_at
      });
    }

    return jsonResp({ ok: false, error: "未知操作" }, 400);
  } catch (err) {
    console.error("sync error:", err);
    return jsonResp(
      { ok: false, error: "云端服务暂时不可用：" + (err && err.message ? err.message : "未知错误") },
      500
    );
  }
};
