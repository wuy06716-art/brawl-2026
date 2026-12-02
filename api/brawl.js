// Vercel Serverless Unified API: /api/brawl
// 零第三方依赖（基于 Node 20 原生 fetch & crypto），直连 RoyaleAPI 代理 + Supabase REST API
// 所需 Vercel 环境变量：
//   BRAWL_API_KEY              - Supercell 官方 Token（白名单 IP 填 45.79.218.79）
//   SUPABASE_URL               - Supabase 项目 URL（例如 https://xxxx.supabase.co）
//   SUPABASE_SERVICE_ROLE_KEY  - Supabase service_role 密钥（仅放服务端环境变量）
//   CRON_SECRET                - 自定义定时同步密钥（用于 GitHub Actions 自动抓库）

const crypto = require('crypto');

const PROXY_BASE = 'https://bsproxy.royaleapi.dev/v1';
const CST_OFFSET_MS = 8 * 3600 * 1000;

// ---------- 工具函数 ----------

function cleanPlayerTag(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^#/, '')
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[^0289PYLQGRJCUV]/g, '');
  return cleaned.length >= 3 ? `#${cleaned}` : null;
}

function parseBattleTime(str) {
  if (!str) return null;
  const iso = String(str).replace(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/,
    '$1-$2-$3T$4:$5:$6'
  );
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}

function toCstInfo(dateObj) {
  const cst = new Date(dateObj.getTime() + CST_OFFSET_MS);
  const dateStr = cst.toISOString().slice(0, 10); // YYYY-MM-DD (UTC+8)
  const hour = cst.getUTCHours();                 // 0-23 (UTC+8)
  const seasonKey = dateStr.slice(0, 7);          // YYYY-MM
  return { dateStr, hour, seasonKey };
}

function getTodayCst() {
  return toCstInfo(new Date()).dateStr;
}

function getSigningSecret() {
  return process.env.APP_SECRET || process.env.CRON_SECRET || process.env.BRAWL_API_KEY || 'brawl-local-fallback';
}

function hashPin(pin, salt) {
  return crypto.createHash('sha256').update(`${salt}:${pin}`).digest('hex');
}

function signSession(tag) {
  const payload = Buffer.from(
    JSON.stringify({ tag, exp: Date.now() + 30 * 24 * 3600 * 1000 })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', getSigningSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : (req.query.token || '').trim();
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', getSigningSecret()).update(payload).digest('base64url');
  if (sig !== expected) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.tag || Date.now() > data.exp) return null;
    return data.tag;
  } catch (_) {
    return null;
  }
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch (_) { return {}; }
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { return {}; }
}

// ---------- Supabase REST 封装 ----------

function isDbConfigured() {
  return Boolean((process.env.SUPABASE_URL || '').trim() && (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim());
}

function getSbBase() {
  return `${process.env.SUPABASE_URL.trim().replace(/\/$/, '')}/rest/v1`;
}

function getSbHeaders(extra = {}) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY.trim();
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

async function sbRequest(path, options = {}) {
  const resp = await fetch(`${getSbBase()}/${path}`, {
    method: options.method || 'GET',
    headers: getSbHeaders(options.headers || {}),
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`Supabase error (${resp.status}): ${text.slice(0, 260)}`);
  }
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) { return text; }
}

async function sbSelectAll(table, queryString, maxRows = 8000) {
  const pageSize = 1000;
  let offset = 0;
  const all = [];
  while (offset < maxRows) {
    const resp = await fetch(`${getSbBase()}/${table}?${queryString}`, {
      headers: getSbHeaders({
        Range: `${offset}-${offset + pageSize - 1}`,
        'Range-Unit': 'items',
      }),
    });
    if (!resp.ok) {
      const t = await resp.text();
      throw new Error(`Supabase query failed (${resp.status}): ${t.slice(0, 200)}`);
    }
    const batch = await resp.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < pageSize) break;
    offset += pageSize;
  }
  return all;
}

// ---------- Brawl Stars API 抓取与解析 ----------

async function fetchBrawlApi(tag) {
  const apiKey = (process.env.BRAWL_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('服务端未配置 BRAWL_API_KEY 环境变量。');
    err.status = 500;
    throw err;
  }
  const encoded = encodeURIComponent(tag);
  const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
  const [pResp, lResp] = await Promise.all([
    fetch(`${PROXY_BASE}/players/${encoded}`, { headers }),
    fetch(`${PROXY_BASE}/players/${encoded}/battlelog`, { headers }),
  ]);

  if (!pResp.ok) {
    const st = pResp.status;
    let msg = `官方接口返回错误 (${st})`;
    if (st === 404) msg = `未找到标签 ${tag}（注意官方接口仅支持国际服）`;
    else if (st === 403) msg = 'API Key 鉴权失败 (403)，请确认白名单 IP 为 45.79.218.79';
    else if (st === 503) msg = 'Supercell 服务器正在维护，请稍后再试';
    const err = new Error(msg);
    err.status = st;
    throw err;
  }

  const player = await pResp.json();
  let battlelog = [];
  if (lResp.ok) {
    const lj = await lResp.json();
    battlelog = Array.isArray(lj.items) ? lj.items : [];
  }
  return { player, battlelog };
}

function detectIsRanked(item) {
  const b = item.battle || {};
  const type = String(b.type || '').toLowerCase();
  if (type === 'soloranked' || type === 'teamranked' || type === 'rankedmatch' || type === 'pro') {
    return true;
  }
  if (type === 'friendly' || type === 'challenge' || type === 'championshipchallenge' || type === 'tournament') {
    return false;
  }
  if (typeof b.trophyChange === 'number') {
    return false;
  }
  if (Array.isArray(b.teams) && b.teams.length === 2) {
    const sample = b.teams[0]?.[0]?.brawler;
    if (sample && typeof sample.trophies === 'number' && sample.trophies >= 1 && sample.trophies <= 25 && (sample.power || 0) >= 9) {
      return true;
    }
  }
  return false;
}

function normalizeBattleRow(playerTag, item) {
  const dt = parseBattleTime(item.battleTime);
  if (!dt) return null;
  const { dateStr, hour, seasonKey } = toCstInfo(dt);
  const b = item.battle || {};
  const mode = item.event?.mode || b.mode || 'unknown';
  const map = item.event?.map || '未知地图';
  const isRanked = detectIsRanked(item);

  let result = 'draw';
  if (b.result === 'victory') result = 'victory';
  else if (b.result === 'defeat') result = 'defeat';
  else if (typeof b.rank === 'number') result = b.rank <= 4 ? 'victory' : 'defeat';

  const norm = (t) => String(t || '').toUpperCase().replace(/^#/, '');
  const myNorm = norm(playerTag);

  let myBrawlerId = null;
  let myBrawlerName = null;
  const teammates = [];
  const opponents = [];

  if (Array.isArray(b.teams)) {
    for (const team of b.teams) {
      const hasMe = team.some((p) => norm(p.tag) === myNorm);
      for (const p of team) {
        const entry = {
          tag: p.tag || '',
          name: p.name || p.tag || '未知',
          brawler: p.brawler?.name || '',
        };
        if (hasMe) {
          if (norm(p.tag) === myNorm) {
            myBrawlerId = p.brawler?.id || null;
            myBrawlerName = p.brawler?.name || null;
          } else if (p.tag) {
            teammates.push(entry);
          }
        } else {
          opponents.push(entry);
        }
      }
    }
  } else if (Array.isArray(b.players)) {
    for (const p of b.players) {
      if (norm(p.tag) === myNorm) {
        myBrawlerId = p.brawler?.id || null;
        myBrawlerName = p.brawler?.name || null;
      }
    }
  }

  const isStar = Boolean(b.starPlayer && norm(b.starPlayer.tag) === myNorm);
  const rawDuration = typeof b.duration === 'number' && b.duration > 0 ? b.duration : 125;

  return {
    player_tag: playerTag,
    battle_time: dt.toISOString(),
    battle_date_cst: dateStr,
    battle_hour_cst: hour,
    season_key: seasonKey,
    is_ranked: isRanked,
    battle_type: b.type || '',
    mode,
    map,
    result,
    trophy_change: typeof b.trophyChange === 'number' ? b.trophyChange : null,
    duration: rawDuration,
    brawler_id: myBrawlerId,
    brawler_name: myBrawlerName,
    is_star_player: isStar,
    teammates,
    opponents,
  };
}

// ---------- 核心同步逻辑（写入 battles + snapshots + 更新 tracked_players） ----------

async function syncPlayerToDb(tag) {
  const { player, battlelog } = await fetchBrawlApi(tag);
  const now = new Date();
  const { dateStr } = toCstInfo(now);

  const brawlers = Array.isArray(player.brawlers) ? player.brawlers : [];
  const maxPowerCount = brawlers.filter((b) => (b.power || 0) >= 11).length;
  const hyperCount = brawlers.reduce(
    (acc, b) => acc + (Array.isArray(b.hyperCharges) ? b.hyperCharges.length : 0),
    0
  );

  const rankedElo =
    typeof player.rankedElo === 'number'
      ? player.rankedElo
      : (typeof player.highestSeasonRankedElo === 'number' ? player.highestSeasonRankedElo : null);
  const rankedName = player.rankedRankName || player.highestSeasonRankedRankName || null;

  // 1. 写入去重对局
  const battleRows = battlelog.map((item) => normalizeBattleRow(tag, item)).filter(Boolean);
  if (battleRows.length > 0) {
    await sbRequest('battles?on_conflict=player_tag,battle_time', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: battleRows,
    });
  }

  // 2. 写入快照（如果最近 10 分钟内刚写入且杯数、排位分完全没变则跳过，节省空间）
  const recentSnaps = await sbRequest(
    `snapshots?player_tag=eq.${encodeURIComponent(tag)}&order=captured_at.desc&limit=1`
  );
  const lastSnap = Array.isArray(recentSnaps) && recentSnaps[0] ? recentSnaps[0] : null;
  const needSnap =
    !lastSnap ||
    lastSnap.snap_date_cst !== dateStr ||
    lastSnap.trophies !== (player.trophies || 0) ||
    lastSnap.ranked_elo !== rankedElo ||
    (now.getTime() - new Date(lastSnap.captured_at).getTime()) > 2 * 3600 * 1000;

  if (needSnap) {
    await sbRequest('snapshots', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: {
        player_tag: tag,
        captured_at: now.toISOString(),
        snap_date_cst: dateStr,
        trophies: player.trophies || 0,
        highest_trophies: player.highestTrophies || 0,
        v3_wins: player['3vs3Victories'] || 0,
        solo_wins: player.soloVictories || 0,
        duo_wins: player.duoVictories || 0,
        ranked_elo: rankedElo,
        ranked_rank_name: rankedName,
        highest_season_elo: typeof player.highestSeasonRankedElo === 'number' ? player.highestSeasonRankedElo : null,
        highest_alltime_elo: typeof player.highestAllTimeRankedElo === 'number' ? player.highestAllTimeRankedElo : null,
        brawler_count: brawlers.length,
        max_power_count: maxPowerCount,
        hypercharge_count: hyperCount,
      },
    });
  }

  // 3. 更新玩家基础信息
  await sbRequest(`tracked_players?player_tag=eq.${encodeURIComponent(tag)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: {
      player_name: player.name || tag,
      icon_id: player.icon?.id || 28000000,
      name_color: player.nameColor || '0xffffffff',
      club_name: player.club?.name || '',
      last_trophies: player.trophies || 0,
      last_highest_trophies: player.highestTrophies || 0,
      last_ranked_elo: rankedElo,
      last_ranked_name: rankedName,
      last_sync_at: now.toISOString(),
    },
  });

  // 4. 检测上个自然月赛季是否已归档（若上个月有排位记录且尚未生成赛季日志，则自动归档）
  const prevMonthDate = new Date(now.getTime() + CST_OFFSET_MS);
  prevMonthDate.setUTCDate(1);
  prevMonthDate.setUTCMonth(prevMonthDate.getUTCMonth() - 1);
  const prevSeasonKey = prevMonthDate.toISOString().slice(0, 7);
  try {
    const existing = await sbRequest(
      `season_reports?player_tag=eq.${encodeURIComponent(tag)}&season_key=eq.${encodeURIComponent(prevSeasonKey)}&limit=1`
    );
    if (!existing || existing.length === 0) {
      const prevBattles = await sbRequest(
        `battles?player_tag=eq.${encodeURIComponent(tag)}&season_key=eq.${encodeURIComponent(prevSeasonKey)}&is_ranked=eq.true&limit=1`
      );
      if (prevBattles && prevBattles.length > 0) {
        await buildAndSaveSeasonReport(tag, prevSeasonKey, `${prevSeasonKey.replace('-', '年')}月 排位赛季`, '');
      }
    }
  } catch (_) {
    // 自动归档失败不影响主同步
  }

  return {
    tag,
    name: player.name,
    trophies: player.trophies,
    rankedElo,
    rankedName,
    syncedBattles: battleRows.length,
    syncedAt: now.toISOString(),
  };
}

// ---------- 聚合统计辅助函数 ----------

function aggregateTopItems(battles) {
  const brawlerMap = {};
  const mateMap = {};
  const mapMap = {};
  const dailyMap = {};

  for (const b of battles) {
    const isWin = b.result === 'victory';
    const isLoss = b.result === 'defeat';

    if (b.brawler_name) {
      if (!brawlerMap[b.brawler_name]) {
        brawlerMap[b.brawler_name] = { name: b.brawler_name, id: b.brawler_id, games: 0, wins: 0, losses: 0, mvp: 0 };
      }
      brawlerMap[b.brawler_name].games++;
      if (isWin) brawlerMap[b.brawler_name].wins++;
      if (isLoss) brawlerMap[b.brawler_name].losses++;
      if (b.is_star_player) brawlerMap[b.brawler_name].mvp++;
    }

    if (Array.isArray(b.teammates)) {
      for (const m of b.teammates) {
        if (!m || !m.tag) continue;
        if (!mateMap[m.tag]) mateMap[m.tag] = { tag: m.tag, name: m.name || m.tag, games: 0, wins: 0, losses: 0 };
        mateMap[m.tag].name = m.name || mateMap[m.tag].name;
        mateMap[m.tag].games++;
        if (isWin) mateMap[m.tag].wins++;
        if (isLoss) mateMap[m.tag].losses++;
      }
    }

    if (b.map) {
      const key = `${b.mode || 'unknown'}|${b.map}`;
      if (!mapMap[key]) mapMap[key] = { mode: b.mode || 'unknown', map: b.map, games: 0, wins: 0, losses: 0 };
      mapMap[key].games++;
      if (isWin) mapMap[key].wins++;
      if (isLoss) mapMap[key].losses++;
    }

    const d = b.battle_date_cst;
    if (d) {
      if (!dailyMap[d]) dailyMap[d] = { date: d, games: 0, wins: 0, losses: 0, draws: 0, mvp: 0 };
      dailyMap[d].games++;
      if (isWin) dailyMap[d].wins++;
      else if (isLoss) dailyMap[d].losses++;
      else dailyMap[d].draws++;
      if (b.is_star_player) dailyMap[d].mvp++;
    }
  }

  const withRate = (arr) =>
    arr.map((x) => ({
      ...x,
      winRate: x.wins + x.losses > 0 ? Number(((x.wins / (x.wins + x.losses)) * 100).toFixed(1)) : 0,
    }));

  const topBrawlers = withRate(Object.values(brawlerMap)).sort((a, b) => b.games - a.games || b.winRate - a.winRate);
  const topTeammates = withRate(Object.values(mateMap)).sort((a, b) => b.games - a.games || b.winRate - a.winRate);
  const mapArr = withRate(Object.values(mapMap));
  const qualifiedMaps = mapArr.filter((m) => m.games >= 2);
  const poolMaps = qualifiedMaps.length ? qualifiedMaps : mapArr;
  const bestMaps = [...poolMaps].sort((a, b) => b.winRate - a.winRate || b.games - a.games).slice(0, 5);
  const worstMaps = [...poolMaps].sort((a, b) => a.winRate - b.winRate || b.games - a.games).slice(0, 5);
  const dailySummary = withRate(Object.values(dailyMap)).sort((a, b) => b.date.localeCompare(a.date));

  return { topBrawlers, topTeammates, bestMaps, worstMaps, dailySummary };
}

async function buildAndSaveSeasonReport(tag, seasonKey, customTitle, notes) {
  const battles = await sbSelectAll(
    'battles',
    `player_tag=eq.${encodeURIComponent(tag)}&season_key=eq.${encodeURIComponent(seasonKey)}&is_ranked=eq.true&order=battle_time.asc`
  );

  const monthStart = `${seasonKey}-01`;
  const [y, m] = seasonKey.split('-').map(Number);
  const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;

  const snaps = await sbSelectAll(
    'snapshots',
    `player_tag=eq.${encodeURIComponent(tag)}&snap_date_cst=gte.${monthStart}&snap_date_cst=lt.${nextMonth}&order=captured_at.asc`
  );
  const eloSnaps = snaps.filter((s) => typeof s.ranked_elo === 'number');

  let wins = 0, losses = 0, draws = 0;
  for (const b of battles) {
    if (b.result === 'victory') wins++;
    else if (b.result === 'defeat') losses++;
    else draws++;
  }
  const winRate = wins + losses > 0 ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0;
  const agg = aggregateTopItems(battles);

  const startElo = eloSnaps.length ? eloSnaps[0].ranked_elo : null;
  const endElo = eloSnaps.length ? eloSnaps[eloSnaps.length - 1].ranked_elo : null;
  let peakElo = null;
  let peakRankName = null;
  for (const s of eloSnaps) {
    if (peakElo === null || s.ranked_elo > peakElo) {
      peakElo = s.ranked_elo;
      peakRankName = s.ranked_rank_name || peakRankName;
    }
  }
  const netElo = startElo !== null && endElo !== null ? endElo - startElo : null;

  const reportRow = {
    player_tag: tag,
    season_key: seasonKey,
    season_title: customTitle || `${seasonKey.replace('-', '年')}月 排位赛季`,
    start_date: battles.length ? battles[0].battle_date_cst : monthStart,
    end_date: battles.length ? battles[battles.length - 1].battle_date_cst : monthStart,
    total_matches: battles.length,
    wins,
    losses,
    draws,
    win_rate: winRate,
    start_elo: startElo,
    peak_elo: peakElo,
    end_elo: endElo,
    net_elo: netElo,
    peak_rank_name: peakRankName,
    top_brawlers: agg.topBrawlers.slice(0, 8),
    top_teammates: agg.topTeammates.slice(0, 8),
    best_maps: agg.bestMaps,
    worst_maps: agg.worstMaps,
    daily_summary: agg.dailySummary,
    notes: notes || '',
  };

  const saved = await sbRequest('season_reports?on_conflict=player_tag,season_key', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: reportRow,
  });

  return Array.isArray(saved) ? saved[0] : reportRow;
}

// ---------- 各路由处理器 ----------

async function handleAuth(req, res) {
  if (!isDbConfigured()) {
    return res.status(500).json({ error: '尚未配置 Supabase 数据库环境变量（SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY）。' });
  }
  const body = await readJsonBody(req);
  const mode = body.mode || 'login'; // login | register
  const tag = cleanPlayerTag(body.tag);
  const pin = String(body.pin || '').trim();

  if (!tag) return res.status(400).json({ error: '请输入有效的国际服玩家标签（如 #2PP）。' });
  if (pin.length < 4 || pin.length > 16) return res.status(400).json({ error: '请设置 4~16 位个人口令（PIN）。' });

  const existing = await sbRequest(`tracked_players?player_tag=eq.${encodeURIComponent(tag)}&limit=1`);
  const user = Array.isArray(existing) && existing[0] ? existing[0] : null;

  if (mode === 'register') {
    if (user) {
      return res.status(409).json({ error: `标签 ${tag} 已经绑定过了，请直接切换到「登录」模式输入口令。` });
    }
    // 先验证该标签在官方 API 是否存在
    await fetchBrawlApi(tag);
    const salt = crypto.randomBytes(12).toString('hex');
    const pinHash = hashPin(pin, salt);
    await sbRequest('tracked_players', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: {
        player_tag: tag,
        pin_hash: pinHash,
        pin_salt: salt,
        baseline_year: Number(getTodayCst().slice(0, 4)),
      },
    });
    const syncRes = await syncPlayerToDb(tag);
    return res.status(200).json({
      token: signSession(tag),
      tag,
      isNew: true,
      sync: syncRes,
    });
  } else {
    if (!user) {
      return res.status(404).json({ error: `标签 ${tag} 尚未绑定追踪，请先点击「首次绑定并开启追踪」。` });
    }
    const checkHash = hashPin(pin, user.pin_salt);
    if (checkHash !== user.pin_hash) {
      return res.status(401).json({ error: '口令不正确，请重试。' });
    }
    return res.status(200).json({
      token: signSession(tag),
      tag,
      playerName: user.player_name,
    });
  }
}

async function handleDashboard(req, res) {
  if (!isDbConfigured()) {
    return res.status(500).json({ error: '尚未配置 Supabase 数据库环境变量。' });
  }
  const tag = verifySession(req);
  if (!tag) return res.status(401).json({ error: '登录已过期，请重新登录。' });

  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : getTodayCst();
  const scope = req.query.scope === 'all' ? 'all' : 'ranked'; // 默认只看排位赛

  const [players, dayBattles, recentDaysRaw, daySnaps, prevSnapRaw, adjRaw, seasonReports] = await Promise.all([
    sbRequest(`tracked_players?player_tag=eq.${encodeURIComponent(tag)}&limit=1`),
    sbSelectAll(
      'battles',
      `player_tag=eq.${encodeURIComponent(tag)}&battle_date_cst=eq.${targetDate}${scope === 'ranked' ? '&is_ranked=eq.true' : ''}&order=battle_time.desc`
    ),
    sbRequest(
      `battles?select=battle_date_cst,is_ranked,result&player_tag=eq.${encodeURIComponent(tag)}&order=battle_date_cst.desc&limit=400`
    ),
    sbRequest(
      `snapshots?player_tag=eq.${encodeURIComponent(tag)}&snap_date_cst=eq.${targetDate}&order=captured_at.asc`
    ),
    sbRequest(
      `snapshots?player_tag=eq.${encodeURIComponent(tag)}&snap_date_cst=lt.${targetDate}&order=captured_at.desc&limit=1`
    ),
    sbRequest(
      `daily_adjustments?player_tag=eq.${encodeURIComponent(tag)}&date_cst=eq.${targetDate}&limit=1`
    ),
    sbRequest(
      `season_reports?player_tag=eq.${encodeURIComponent(tag)}&order=season_key.desc`
    ),
  ]);

  const profile = players?.[0] || { player_tag: tag };

  // 计算当日（0:00-24:00 北京时间）战绩
  let wins = 0, losses = 0, draws = 0, mvpCount = 0, totalDuration = 0, netTrophyFromLog = 0;
  for (const b of dayBattles) {
    if (b.result === 'victory') wins++;
    else if (b.result === 'defeat') losses++;
    else draws++;
    if (b.is_star_player) mvpCount++;
    totalDuration += b.duration || 0;
    if (typeof b.trophy_change === 'number') netTrophyFromLog += b.trophy_change;
  }
  const winRate = wins + losses > 0 ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0;

  // 计算当日排位分 ELO 变化（对比当天0点前最近一条快照 -> 当天最后一条快照）
  const prevSnap = prevSnapRaw?.[0] || null;
  const eloSnapsToday = (daySnaps || []).filter((s) => typeof s.ranked_elo === 'number');
  const startElo =
    prevSnap && typeof prevSnap.ranked_elo === 'number'
      ? prevSnap.ranked_elo
      : (eloSnapsToday.length ? eloSnapsToday[0].ranked_elo : null);
  const endElo = eloSnapsToday.length ? eloSnapsToday[eloSnapsToday.length - 1].ranked_elo : startElo;
  const autoEloDelta = startElo !== null && endElo !== null ? endElo - startElo : null;

  const adjustment = adjRaw?.[0] || null;
  const finalEloDelta =
    adjustment && typeof adjustment.elo_override === 'number'
      ? adjustment.elo_override
      : autoEloDelta;

  // 统计最近有对局的日期列表（用于日期快捷切换）
  const dateSummaryMap = {};
  for (const row of recentDaysRaw || []) {
    if (scope === 'ranked' && !row.is_ranked) continue;
    const d = row.battle_date_cst;
    if (!dateSummaryMap[d]) dateSummaryMap[d] = { date: d, total: 0, wins: 0, losses: 0 };
    dateSummaryMap[d].total++;
    if (row.result === 'victory') dateSummaryMap[d].wins++;
    else if (row.result === 'defeat') dateSummaryMap[d].losses++;
  }
  const activeDates = Object.values(dateSummaryMap)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 14);

  // 当日英雄与队友小计
  const dayAgg = aggregateTopItems(dayBattles);

  // 当前赛季实时进度（当前自然月 YYYY-MM）
  const currentSeasonKey = getTodayCst().slice(0, 7);
  const currentSeasonBattles = await sbSelectAll(
    'battles',
    `player_tag=eq.${encodeURIComponent(tag)}&season_key=eq.${encodeURIComponent(currentSeasonKey)}&is_ranked=eq.true&order=battle_time.desc`
  );
  let curWins = 0, curLosses = 0;
  for (const b of currentSeasonBattles) {
    if (b.result === 'victory') curWins++;
    else if (b.result === 'defeat') curLosses++;
  }
  const curSeasonAgg = aggregateTopItems(currentSeasonBattles);

  return res.status(200).json({
    profile: {
      tag: profile.player_tag,
      name: profile.player_name,
      iconId: profile.icon_id,
      nameColor: profile.name_color,
      clubName: profile.club_name,
      lastTrophies: profile.last_trophies,
      lastHighestTrophies: profile.last_highest_trophies,
      lastRankedElo: profile.last_ranked_elo,
      lastRankedName: profile.last_ranked_name,
      lastSyncAt: profile.last_sync_at,
      baselineYear: profile.baseline_year,
      baselineTrophies: profile.baseline_trophies,
      baselinePlayHours: profile.baseline_play_hours,
      baselineSeasons: profile.baseline_seasons || [],
    },
    todayCst: getTodayCst(),
    selectedDate: targetDate,
    scope,
    daySummary: {
      total: dayBattles.length,
      wins,
      losses,
      draws,
      winRate,
      mvpCount,
      durationSeconds: totalDuration,
      startElo,
      endElo,
      autoEloDelta,
      eloDelta: finalEloDelta,
      isEloOverridden: Boolean(adjustment && typeof adjustment.elo_override === 'number'),
      note: adjustment?.note || '',
      netTrophyFromLog,
      topBrawlers: dayAgg.topBrawlers.slice(0, 5),
      topTeammates: dayAgg.topTeammates.slice(0, 5),
    },
    dayBattles,
    activeDates,
    currentSeason: {
      seasonKey: currentSeasonKey,
      total: currentSeasonBattles.length,
      wins: curWins,
      losses: curLosses,
      winRate: curWins + curLosses > 0 ? Number(((curWins / (curWins + curLosses)) * 100).toFixed(1)) : 0,
      topBrawlers: curSeasonAgg.topBrawlers.slice(0, 5),
      topTeammates: curSeasonAgg.topTeammates.slice(0, 5),
      bestMaps: curSeasonAgg.bestMaps.slice(0, 3),
    },
    seasonReports: seasonReports || [],
  });
}

async function handleWrapped(req, res) {
  const year = Number(req.query.year) || Number(getTodayCst().slice(0, 4));
  const sessionTag = verifySession(req);
  const queryTag = cleanPlayerTag(req.query.tag);
  const tag = queryTag || sessionTag;

  if (!tag) {
    return res.status(400).json({ error: '请先登录个人 ID，或输入要查看年度总结的玩家标签。' });
  }

  // 实时拉一次官方档案用于补充全英雄池数据
  let livePlayer = null;
  try {
    const live = await fetchBrawlApi(tag);
    livePlayer = live.player;
  } catch (_) {
    livePlayer = null;
  }

  let profile = null;
  let yearBattles = [];
  let yearSnaps = [];
  let archivedSeasons = [];

  if (isDbConfigured()) {
    const startDate = `${year}-01-01`;
    const endDate = `${year}-12-31`;
    const [pRows, bRows, sRows, srRows] = await Promise.all([
      sbRequest(`tracked_players?player_tag=eq.${encodeURIComponent(tag)}&limit=1`),
      sbSelectAll(
        'battles',
        `player_tag=eq.${encodeURIComponent(tag)}&battle_date_cst=gte.${startDate}&battle_date_cst=lte.${endDate}&order=battle_time.asc`
      ),
      sbSelectAll(
        'snapshots',
        `player_tag=eq.${encodeURIComponent(tag)}&snap_date_cst=gte.${startDate}&snap_date_cst=lte.${endDate}&order=captured_at.asc`
      ),
      sbRequest(
        `season_reports?player_tag=eq.${encodeURIComponent(tag)}&season_key=like.${year}-*&order=season_key.asc`
      ),
    ]);
    profile = pRows?.[0] || null;
    yearBattles = bRows || [];
    yearSnaps = sRows || [];
    archivedSeasons = srRows || [];
  }

  if (!profile && !livePlayer) {
    return res.status(404).json({ error: `未找到玩家 ${tag} 的档案或云端追踪记录。` });
  }

  // 1. 游玩时间（真实入库总时长 + 补录/生涯参考）
  const recordedDurationSec = yearBattles.reduce((acc, b) => acc + (b.duration || 0), 0);
  const recordedHours = Number((recordedDurationSec / 3600).toFixed(1));
  const baselineHours =
    profile && profile.baseline_year === year && Number(profile.baseline_play_hours) > 0
      ? Number(profile.baseline_play_hours)
      : 0;
  const totalYearHours = Number((recordedHours + baselineHours).toFixed(1));

  // 2. 增加的杯数（对比年初补录基线或本年首条快照）
  const currentTrophies = livePlayer?.trophies ?? profile?.last_trophies ?? 0;
  const earliestSnapTrophies = yearSnaps.length ? yearSnaps[0].trophies : null;
  const baselineTrophies =
    profile && profile.baseline_year === year && typeof profile.baseline_trophies === 'number'
      ? profile.baseline_trophies
      : earliestSnapTrophies;
  const trophyGain = baselineTrophies !== null ? currentTrophies - baselineTrophies : null;

  // 3. 全年对局聚合（最爱玩的英雄、组队最多的队友、地图、24小时活跃、神仙日/血压日）
  let wins = 0, losses = 0, draws = 0, mvpCount = 0, rankedTotal = 0, rankedWins = 0, rankedLosses = 0;
  const hourly = Array(24).fill(0);
  const modeCounts = {};
  const seasonLiveMap = {};

  for (const b of yearBattles) {
    if (b.result === 'victory') wins++;
    else if (b.result === 'defeat') losses++;
    else draws++;
    if (b.is_star_player) mvpCount++;
    if (typeof b.battle_hour_cst === 'number' && b.battle_hour_cst >= 0 && b.battle_hour_cst < 24) {
      hourly[b.battle_hour_cst]++;
    }
    const m = b.mode || 'unknown';
    modeCounts[m] = (modeCounts[m] || 0) + 1;

    if (b.is_ranked) {
      rankedTotal++;
      if (b.result === 'victory') rankedWins++;
      else if (b.result === 'defeat') rankedLosses++;

      const sk = b.season_key || b.battle_date_cst.slice(0, 7);
      if (!seasonLiveMap[sk]) {
        seasonLiveMap[sk] = { season_key: sk, season_title: `${sk.replace('-', '年')}月 排位赛季`, total_matches: 0, wins: 0, losses: 0, peak_elo: null, end_elo: null, peak_rank_name: null, source: 'auto' };
      }
      seasonLiveMap[sk].total_matches++;
      if (b.result === 'victory') seasonLiveMap[sk].wins++;
      else if (b.result === 'defeat') seasonLiveMap[sk].losses++;
    }
  }

  // 把快照里的每月排位峰值填进实时赛季表
  for (const s of yearSnaps) {
    if (typeof s.ranked_elo !== 'number') continue;
    const sk = s.snap_date_cst.slice(0, 7);
    if (!seasonLiveMap[sk]) {
      seasonLiveMap[sk] = { season_key: sk, season_title: `${sk.replace('-', '年')}月 排位赛季`, total_matches: 0, wins: 0, losses: 0, peak_elo: s.ranked_elo, end_elo: s.ranked_elo, peak_rank_name: s.ranked_rank_name, source: 'auto' };
    } else {
      if (seasonLiveMap[sk].peak_elo === null || s.ranked_elo > seasonLiveMap[sk].peak_elo) {
        seasonLiveMap[sk].peak_elo = s.ranked_elo;
        seasonLiveMap[sk].peak_rank_name = s.ranked_rank_name || seasonLiveMap[sk].peak_rank_name;
      }
      seasonLiveMap[sk].end_elo = s.ranked_elo;
    }
  }

  // 合并：历史补录赛季 + 实时自动赛季 + 已归档赛季（优先级：归档 > 实时 > 补录）
  const mergedSeasons = {};
  if (profile && profile.baseline_year === year && Array.isArray(profile.baseline_seasons)) {
    for (const bs of profile.baseline_seasons) {
      if (!bs.season_key) continue;
      mergedSeasons[bs.season_key] = {
        season_key: bs.season_key,
        season_title: bs.season_title || `${bs.season_key} 赛季`,
        total_matches: Number(bs.total_matches) || 0,
        wins: Number(bs.wins) || 0,
        losses: Number(bs.losses) || 0,
        win_rate: Number(bs.win_rate) || 0,
        peak_elo: bs.peak_elo ? Number(bs.peak_elo) : null,
        end_elo: bs.end_elo ? Number(bs.end_elo) : null,
        peak_rank_name: bs.peak_rank_name || '-',
        source: 'baseline',
      };
    }
  }
  for (const [sk, v] of Object.entries(seasonLiveMap)) {
    v.win_rate = v.wins + v.losses > 0 ? Number(((v.wins / (v.wins + v.losses)) * 100).toFixed(1)) : 0;
    mergedSeasons[sk] = { ...(mergedSeasons[sk] || {}), ...v };
  }
  for (const sr of archivedSeasons) {
    mergedSeasons[sr.season_key] = { ...sr, source: 'archived' };
  }
  const seasonsList = Object.values(mergedSeasons).sort((a, b) => a.season_key.localeCompare(b.season_key));

  const agg = aggregateTopItems(yearBattles);

  // 活跃日、最强日、血压飙升日
  const activeDaysCount = agg.dailySummary.length;
  const bestDay = [...agg.dailySummary].sort((a, b) => (b.wins - b.losses) - (a.wins - a.losses) || b.wins - a.wins)[0] || null;
  const worstDay = [...agg.dailySummary].sort((a, b) => (a.wins - a.losses) - (b.wins - b.losses) || b.losses - a.losses)[0] || null;

  // 找出最爱打游戏的时段
  let peakHour = 21;
  let peakHourGames = 0;
  hourly.forEach((c, h) => {
    if (c > peakHourGames) { peakHourGames = c; peakHour = h; }
  });

  // 快照趋势（每日取最后一条快照用于年度杯数曲线）
  const snapByDay = {};
  for (const s of yearSnaps) snapByDay[s.snap_date_cst] = s;
  const trophyTrend = Object.values(snapByDay)
    .sort((a, b) => a.snap_date_cst.localeCompare(b.snap_date_cst))
    .map((s) => ({ date: s.snap_date_cst, trophies: s.trophies, rankedElo: s.ranked_elo }));

  // 英雄池练度（来自实时档案）
  const liveBrawlers = livePlayer?.brawlers || [];
  const topByTrophies = [...liveBrawlers]
    .sort((a, b) => (b.highestTrophies - a.highestTrophies) || (b.trophies - a.trophies))
    .slice(0, 5)
    .map((b) => ({
      id: b.id,
      name: b.name,
      trophies: b.trophies,
      highestTrophies: b.highestTrophies,
      power: b.power,
      maxWinStreak: b.maxWinStreak || 0,
      hasHyper: Array.isArray(b.hyperCharges) && b.hyperCharges.length > 0,
    }));

  const maxPowerCount = liveBrawlers.filter((b) => b.power >= 11).length;
  const hyperCount = liveBrawlers.reduce((a, b) => a + (Array.isArray(b.hyperCharges) ? b.hyperCharges.length : 0), 0);
  const tier1kCount = liveBrawlers.filter((b) => (b.highestTrophies || 0) >= 1000).length;

  return res.status(200).json({
    year,
    isTracked: Boolean(profile),
    trackingSince: profile?.created_at || null,
    player: {
      tag,
      name: livePlayer?.name || profile?.player_name || tag,
      iconId: livePlayer?.icon?.id || profile?.icon_id || 28000000,
      nameColor: livePlayer?.nameColor || profile?.name_color || '0xffffffff',
      clubName: livePlayer?.club?.name || profile?.club_name || '暂无战队',
      currentTrophies,
      highestTrophies: livePlayer?.highestTrophies ?? profile?.last_highest_trophies ?? currentTrophies,
      v3Wins: livePlayer?.['3vs3Victories'] || 0,
      soloWins: livePlayer?.soloVictories || 0,
      duoWins: livePlayer?.duoVictories || 0,
      peakRankedName: livePlayer?.highestAllTimeRankedRankName || profile?.last_ranked_name || '-',
      peakRankedElo: livePlayer?.highestAllTimeRankedElo || profile?.last_ranked_elo || null,
      brawlerCount: liveBrawlers.length,
      maxPowerCount,
      hyperCount,
      tier1kCount,
    },
    metrics: {
      recordedMatches: yearBattles.length,
      wins,
      losses,
      draws,
      winRate: wins + losses > 0 ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0,
      mvpCount,
      rankedTotal,
      rankedWins,
      rankedLosses,
      rankedWinRate: rankedWins + rankedLosses > 0 ? Number(((rankedWins / (rankedWins + rankedLosses)) * 100).toFixed(1)) : 0,
      recordedHours,
      baselineHours,
      totalYearHours,
      baselineTrophies,
      trophyGain,
      activeDaysCount,
      peakHour,
      peakHourGames,
      hourly,
      modeCounts,
      bestDay,
      worstDay,
    },
    seasons: seasonsList,
    topPlayedBrawlers: agg.topBrawlers.slice(0, 6),
    topTrophyBrawlers: topByTrophies,
    topTeammates: agg.topTeammates.slice(0, 6),
    bestMaps: agg.bestMaps,
    worstMaps: agg.worstMaps,
    trophyTrend,
    baselineConfig: profile
      ? {
          year: profile.baseline_year || year,
          trophies: profile.baseline_trophies,
          playHours: profile.baseline_play_hours,
          seasons: profile.baseline_seasons || [],
        }
      : null,
  });
}

// ---------- 主入口 ----------

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-cron-secret');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const action = String(req.query.action || '').toLowerCase();

  try {
    // 兼容旧版直接传 ?tag=XXX 的只读查询
    if (!action && req.query.tag) {
      const tag = cleanPlayerTag(req.query.tag);
      if (!tag) return res.status(400).json({ error: '无效玩家标签' });
      const data = await fetchBrawlApi(tag);
      return res.status(200).json({ ...data, fetchedAt: new Date().toISOString() });
    }

    if (action === 'health') {
      return res.status(200).json({
        ok: true,
        hasBrawlKey: Boolean((process.env.BRAWL_API_KEY || '').trim()),
        hasSupabase: isDbConfigured(),
        todayCst: getTodayCst(),
      });
    }

    if (action === 'auth' && req.method === 'POST') {
      return await handleAuth(req, res);
    }

    if (action === 'sync') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const tag = verifySession(req);
      if (!tag) return res.status(401).json({ error: '请先登录后再同步。' });
      const result = await syncPlayerToDb(tag);
      return res.status(200).json(result);
    }

    if (action === 'cron') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const expected = (process.env.CRON_SECRET || '').trim();
      const got = (req.headers['x-cron-secret'] || req.query.secret || '').toString().trim();
      if (!expected || got !== expected) {
        return res.status(401).json({ error: 'CRON_SECRET 校验失败。' });
      }
      const players = await sbRequest('tracked_players?select=player_tag');
      const results = [];
      for (const p of players || []) {
        try {
          const r = await syncPlayerToDb(p.player_tag);
          results.push({ ok: true, ...r });
        } catch (e) {
          results.push({ ok: false, tag: p.player_tag, error: e.message });
        }
      }
      return res.status(200).json({ synced: results.length, results, timeCst: getTodayCst() });
    }

    if (action === 'dashboard') {
      return await handleDashboard(req, res);
    }

    if (action === 'adjust' && req.method === 'POST') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const tag = verifySession(req);
      if (!tag) return res.status(401).json({ error: '请先登录。' });
      const body = await readJsonBody(req);
      const dateCst = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : getTodayCst();
      const eloOverride = body.eloOverride === '' || body.eloOverride === null || body.eloOverride === undefined
        ? null
        : Number(body.eloOverride);
      const note = String(body.note || '').slice(0, 500);
      await sbRequest('daily_adjustments?on_conflict=player_tag,date_cst', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: {
          player_tag: tag,
          date_cst: dateCst,
          elo_override: Number.isFinite(eloOverride) ? eloOverride : null,
          note,
          updated_at: new Date().toISOString(),
        },
      });
      return res.status(200).json({ ok: true });
    }

    if (action === 'archive_season' && req.method === 'POST') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const tag = verifySession(req);
      if (!tag) return res.status(401).json({ error: '请先登录。' });
      const body = await readJsonBody(req);
      const seasonKey = /^\d{4}-\d{2}$/.test(body.seasonKey || '') ? body.seasonKey : getTodayCst().slice(0, 7);
      const saved = await buildAndSaveSeasonReport(tag, seasonKey, body.seasonTitle, body.notes);
      return res.status(200).json({ ok: true, report: saved });
    }

    if (action === 'save_baseline' && req.method === 'POST') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const tag = verifySession(req);
      if (!tag) return res.status(401).json({ error: '请先登录。' });
      const body = await readJsonBody(req);
      await sbRequest(`tracked_players?player_tag=eq.${encodeURIComponent(tag)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: {
          baseline_year: Number(body.year) || Number(getTodayCst().slice(0, 4)),
          baseline_trophies: body.trophies === '' || body.trophies === null ? null : Number(body.trophies),
          baseline_play_hours: body.playHours === '' || body.playHours === null ? null : Number(body.playHours),
          baseline_seasons: Array.isArray(body.seasons) ? body.seasons : [],
        },
      });
      return res.status(200).json({ ok: true });
    }

    if (action === 'wrapped') {
      return await handleWrapped(req, res);
    }

    return res.status(400).json({ error: `未知请求类型 action=${action}` });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || '服务端内部错误' });
  }
};
