// Vercel Serverless Unified API: /api/brawl (v3 大局统计 & 大局加减分版)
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
  const dateStr = cst.toISOString().slice(0, 10);
  const hour = cst.getUTCHours();
  const seasonKey = dateStr.slice(0, 7);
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
    _ts: dt.getTime(),
  };
}

// ---------- 排位赛三局两胜（BO3）“大局”分组核心算法 ----------
// 荒野乱斗排位赛每个“大局”为三局两胜制（最多 3 个小局）：
// 同一大局内连续小局的间隔通常在几分钟以内（BP + 结算 + 下一局通常 < 18 分钟），
// 且一旦某一方先赢 2 局（2-0 或 2-1）该大局即结束，下一场会开启新的大局。
// 同时若玩家当前排位 ELO 在两次同步间发生了变化，可把 ELO 净变化精准归属到刚结束的大局上！

function groupBattlesIntoSeries(rawBattles, currentRankedElo, prevRankedElo) {
  const sortedAsc = [...rawBattles].sort((a, b) => new Date(a.battle_time).getTime() - new Date(b.battle_time).getTime());
  const seriesList = [];
  let current = null;

  for (let i = 0; i < sortedAsc.length; i++) {
    const b = sortedAsc[i];
    const ts = new Date(b.battle_time).getTime();

    if (!b.is_ranked) {
      // 非排位赛（如普通杯赛/活动），每个小局独立成一条记录
      const sid = `ladder_${ts}_${i}`;
      seriesList.push({
        series_id: sid,
        is_ranked: false,
        battle_time: b.battle_time,
        end_time: b.battle_time,
        battle_date_cst: b.battle_date_cst,
        battle_hour_cst: b.battle_hour_cst,
        season_key: b.season_key,
        mode: b.mode,
        map: b.map,
        outcome: b.result || 'draw',
        wins: b.result === 'victory' ? 1 : 0,
        losses: b.result === 'defeat' ? 1 : 0,
        draws: b.result === 'draw' ? 1 : 0,
        score_text: b.result === 'victory' ? '胜' : (b.result === 'defeat' ? '负' : '平'),
        elo_change: null,
        trophy_change: b.trophy_change,
        duration: b.duration || 120,
        is_star_player: Boolean(b.is_star_player),
        brawler_name: b.brawler_name,
        teammates: b.teammates || [],
        opponents: b.opponents || [],
        rounds: [b],
      });
      continue;
    }

    // 排位赛：判断是否属于同一个三局两胜（BO3）“大局”
    const gapMinutes = current ? (ts - current._lastTs) / 60000 : Infinity;
    const seriesFinished = current && (current.wins >= 2 || current.losses >= 2 || current.rounds.length >= 3);
    const sameSeries = current && !seriesFinished && gapMinutes <= 22;

    if (!sameSeries) {
      current = {
        series_id: `bo3_${ts}_${i}`,
        is_ranked: true,
        battle_time: b.battle_time,
        end_time: b.battle_time,
        battle_date_cst: b.battle_date_cst,
        battle_hour_cst: b.battle_hour_cst,
        season_key: b.season_key,
        mode: b.mode,
        map: b.map,
        outcome: 'in_progress',
        wins: 0,
        losses: 0,
        draws: 0,
        score_text: '0-0',
        elo_change: typeof b.series_elo_change === 'number' ? b.series_elo_change : null,
        trophy_change: null,
        duration: 0,
        is_star_player: false,
        brawler_name: b.brawler_name,
        teammates: b.teammates || [],
        opponents: b.opponents || [],
        rounds: [],
        _lastTs: ts,
      };
      seriesList.push(current);
    }

    current.rounds.push(b);
    current.end_time = b.battle_time;
    current._lastTs = ts;
    current.duration += b.duration || 125;
    if (b.is_star_player) current.is_star_player = true;
    if (b.brawler_name) current.brawler_name = b.brawler_name;
    if (Array.isArray(b.teammates) && b.teammates.length) current.teammates = b.teammates;
    if (Array.isArray(b.opponents) && b.opponents.length) current.opponents = b.opponents;
    if (typeof b.series_elo_change === 'number') current.elo_change = b.series_elo_change;

    if (b.result === 'victory') current.wins++;
    else if (b.result === 'defeat') current.losses++;
    else current.draws++;

    current.score_text = `${current.wins} - ${current.losses}`;
    if (current.wins >= 2) current.outcome = 'victory';
    else if (current.losses >= 2) current.outcome = 'defeat';
    else if (current.rounds.length >= 3) {
      current.outcome = current.wins > current.losses ? 'victory' : (current.losses > current.wins ? 'defeat' : 'draw');
    } else {
      current.outcome = current.wins > current.losses ? 'victory' : (current.losses > current.wins ? 'defeat' : 'in_progress');
    }
  }

  // 如果最新一个排位大局刚打完且尚未记录 elo_change，且当前 ELO 相比上次已知 ELO 有变动，则把差值附在该大局上
  if (
    typeof currentRankedElo === 'number' &&
    typeof prevRankedElo === 'number' &&
    currentRankedElo !== prevRankedElo
  ) {
    for (let idx = seriesList.length - 1; idx >= 0; idx--) {
      const s = seriesList[idx];
      if (s.is_ranked && s.elo_change === null && (s.wins >= 2 || s.losses >= 2 || s.rounds.length >= 1)) {
        s.elo_change = currentRankedElo - prevRankedElo;
        break;
      }
    }
  }

  return seriesList;
}

// ---------- 核心同步逻辑 ----------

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

  // 读取玩家历史记录，拿到上一轮排位分以推算刚打完的“大局”加减分
  const prevPlayers = await sbRequest(
    `tracked_players?select=last_ranked_elo,prev_ranked_elo&player_tag=eq.${encodeURIComponent(tag)}&limit=1`
  );
  const pRow = Array.isArray(prevPlayers) && prevPlayers[0] ? prevPlayers[0] : {};
  const lastKnownElo = typeof pRow.last_ranked_elo === 'number' ? pRow.last_ranked_elo : null;

  // 归一化本次抓取的小局并按 BO3 合并为“大局”
  const normalizedSmall = battlelog.map((item) => normalizeBattleRow(tag, item)).filter(Boolean);
  const groupedSeries = groupBattlesIntoSeries(normalizedSmall, rankedElo, lastKnownElo);

  const seriesMetaByBattleTime = {};
  for (const s of groupedSeries) {
    (s.rounds || []).forEach((r, rIdx) => {
      seriesMetaByBattleTime[r.battle_time] = {
        series_id: s.series_id,
        series_round: rIdx + 1,
        series_elo_change: rIdx === s.rounds.length - 1 ? s.elo_change : null,
        series_outcome: s.outcome,
      };
    });
  }

  const battleRows = normalizedSmall.map((row) => {
    const meta = seriesMetaByBattleTime[row.battle_time] || {};
    const { _ts, ...cleanRow } = row;
    return {
      ...cleanRow,
      series_id: meta.series_id || null,
      series_round: meta.series_round || 1,
      series_elo_change: typeof meta.series_elo_change === 'number' ? meta.series_elo_change : null,
      series_outcome: meta.series_outcome || row.result,
      raw_elo_after: typeof rankedElo === 'number' ? rankedElo : null,
    };
  });

  if (battleRows.length > 0) {
    await sbRequest('battles?on_conflict=player_tag,battle_time', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: battleRows,
    });
  }

  // 写入快照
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

  // 更新玩家基础信息，并把本轮排位分保存为下次对比的基准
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
      prev_ranked_elo: lastKnownElo,
      last_ranked_elo: rankedElo,
      last_ranked_name: rankedName,
      last_sync_at: now.toISOString(),
    },
  });

  // 自动归档上月排位赛季报告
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
  } catch (_) {}

  return {
    tag,
    name: player.name,
    trophies: player.trophies,
    rankedElo,
    rankedName,
    syncedBattles: battleRows.length,
    syncedSeries: groupedSeries.length,
    syncedAt: now.toISOString(),
  };
}

// ---------- 按“大局”聚合统计（BO3 算 1 个大局，不把小局拆成多把） ----------

function aggregateBySeries(seriesList) {
  const brawlerMap = {};
  const mateMap = {};
  const mapMap = {};
  const dailyMap = {};

  for (const s of seriesList) {
    const isWin = s.outcome === 'victory';
    const isLoss = s.outcome === 'defeat';

    if (s.brawler_name) {
      if (!brawlerMap[s.brawler_name]) {
        brawlerMap[s.brawler_name] = { name: s.brawler_name, id: s.brawler_id, seriesCount: 0, wins: 0, losses: 0, mvp: 0 };
      }
      brawlerMap[s.brawler_name].seriesCount++;
      if (isWin) brawlerMap[s.brawler_name].wins++;
      if (isLoss) brawlerMap[s.brawler_name].losses++;
      if (s.is_star_player) brawlerMap[s.brawler_name].mvp++;
    }

    if (Array.isArray(s.teammates)) {
      for (const m of s.teammates) {
        if (!m || !m.tag) continue;
        if (!mateMap[m.tag]) mateMap[m.tag] = { tag: m.tag, name: m.name || m.tag, seriesCount: 0, wins: 0, losses: 0 };
        mateMap[m.tag].name = m.name || mateMap[m.tag].name;
        mateMap[m.tag].seriesCount++;
        if (isWin) mateMap[m.tag].wins++;
        if (isLoss) mateMap[m.tag].losses++;
      }
    }

    if (s.map) {
      const key = `${s.mode || 'unknown'}|${s.map}`;
      if (!mapMap[key]) mapMap[key] = { mode: s.mode || 'unknown', map: s.map, seriesCount: 0, wins: 0, losses: 0 };
      mapMap[key].seriesCount++;
      if (isWin) mapMap[key].wins++;
      if (isLoss) mapMap[key].losses++;
    }

    const d = s.battle_date_cst;
    if (d) {
      if (!dailyMap[d]) dailyMap[d] = { date: d, seriesCount: 0, wins: 0, losses: 0, draws: 0, mvp: 0, eloDelta: 0 };
      dailyMap[d].seriesCount++;
      if (isWin) dailyMap[d].wins++;
      else if (isLoss) dailyMap[d].losses++;
      else dailyMap[d].draws++;
      if (s.is_star_player) dailyMap[d].mvp++;
      if (typeof s.elo_change === 'number') dailyMap[d].eloDelta += s.elo_change;
    }
  }

  const withRate = (arr) =>
    arr.map((x) => ({
      ...x,
      winRate: x.wins + x.losses > 0 ? Number(((x.wins / (x.wins + x.losses)) * 100).toFixed(1)) : 0,
    }));

  const topBrawlers = withRate(Object.values(brawlerMap)).sort((a, b) => b.seriesCount - a.seriesCount || b.winRate - a.winRate);
  const topTeammates = withRate(Object.values(mateMap)).sort((a, b) => b.seriesCount - a.seriesCount || b.winRate - a.winRate);
  const mapArr = withRate(Object.values(mapMap));
  const qualifiedMaps = mapArr.filter((m) => m.seriesCount >= 2);
  const poolMaps = qualifiedMaps.length ? qualifiedMaps : mapArr;
  const bestMaps = [...poolMaps].sort((a, b) => b.winRate - a.winRate || b.seriesCount - a.seriesCount).slice(0, 5);
  const worstMaps = [...poolMaps].sort((a, b) => a.winRate - b.winRate || b.seriesCount - a.seriesCount).slice(0, 5);
  const dailySummary = withRate(Object.values(dailyMap)).sort((a, b) => b.date.localeCompare(a.date));

  return { topBrawlers, topTeammates, bestMaps, worstMaps, dailySummary };
}

async function buildAndSaveSeasonReport(tag, seasonKey, customTitle, notes) {
  const battles = await sbSelectAll(
    'battles',
    `player_tag=eq.${encodeURIComponent(tag)}&season_key=eq.${encodeURIComponent(seasonKey)}&is_ranked=eq.true&order=battle_time.asc`
  );
  const seriesList = groupBattlesIntoSeries(battles, null, null);

  const monthStart = `${seasonKey}-01`;
  const [y, m] = seasonKey.split('-').map(Number);
  const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;

  const snaps = await sbSelectAll(
    'snapshots',
    `player_tag=eq.${encodeURIComponent(tag)}&snap_date_cst=gte.${monthStart}&snap_date_cst=lt.${nextMonth}&order=captured_at.asc`
  );
  const eloSnaps = snaps.filter((s) => typeof s.ranked_elo === 'number');

  let wins = 0, losses = 0, draws = 0;
  for (const s of seriesList) {
    if (s.outcome === 'victory') wins++;
    else if (s.outcome === 'defeat') losses++;
    else draws++;
  }
  const winRate = wins + losses > 0 ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0;
  const agg = aggregateBySeries(seriesList);

  const startElo = eloSnaps.length ? eloSnaps[0].ranked_elo : null;
  const endElo = eloSnaps.length ? eloSnaps[eloSnaps.length - 1].ranked_elo : null;
  let peakElo = null;
  let peakRankName = null;
  for (const sn of eloSnaps) {
    if (peakElo === null || sn.ranked_elo > peakElo) {
      peakElo = sn.ranked_elo;
      peakRankName = sn.ranked_rank_name || peakRankName;
    }
  }
  const netElo = startElo !== null && endElo !== null ? endElo - startElo : null;

  const reportRow = {
    player_tag: tag,
    season_key: seasonKey,
    season_title: customTitle || `${seasonKey.replace('-', '年')}月 排位赛季`,
    start_date: seriesList.length ? seriesList[0].battle_date_cst : monthStart,
    end_date: seriesList.length ? seriesList[seriesList.length - 1].battle_date_cst : monthStart,
    total_matches: seriesList.length, // 存的是“大局”数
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
  const mode = body.mode || 'login';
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
  const scope = req.query.scope === 'all' ? 'all' : 'ranked';

  // 多拉取前一天最后几场小局，防止跨零点三局两胜大局被切断
  const prevDayDate = new Date(new Date(`${targetDate}T12:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);

  const [players, windowBattles, recentDaysRaw, daySnaps, prevSnapRaw, adjRaw, seasonReports] = await Promise.all([
    sbRequest(`tracked_players?player_tag=eq.${encodeURIComponent(tag)}&limit=1`),
    sbSelectAll(
      'battles',
      `player_tag=eq.${encodeURIComponent(tag)}&battle_date_cst=gte.${prevDayDate}&battle_date_cst=lte.${targetDate}${scope === 'ranked' ? '&is_ranked=eq.true' : ''}&order=battle_time.asc`
    ),
    sbRequest(
      `battles?select=battle_date_cst,is_ranked,result,series_id,series_outcome&player_tag=eq.${encodeURIComponent(tag)}&order=battle_date_cst.desc&limit=800`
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

  // 把小局合并为“大局”（三局两胜制只算 1 个大局）
  const allWindowSeries = groupBattlesIntoSeries(windowBattles, profile.last_ranked_elo, profile.prev_ranked_elo);
  const daySeries = allWindowSeries
    .filter((s) => s.battle_date_cst === targetDate)
    .sort((a, b) => new Date(b.end_time || b.battle_time).getTime() - new Date(a.end_time || a.battle_time).getTime());

  let wins = 0, losses = 0, draws = 0, mvpCount = 0, totalDuration = 0, seriesEloSum = 0, hasAnySeriesElo = false;
  for (const s of daySeries) {
    if (s.outcome === 'victory') wins++;
    else if (s.outcome === 'defeat') losses++;
    else if (s.outcome === 'draw') draws++;
    if (s.is_star_player) mvpCount++;
    totalDuration += s.duration || 0;
    if (typeof s.elo_change === 'number') {
      seriesEloSum += s.elo_change;
      hasAnySeriesElo = true;
    }
  }
  const winRate = wins + losses > 0 ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0;

  // 快照差值作为兜底；若大局上有累计 ELO 变动则优先展示更精准的排位分净变化
  const prevSnap = prevSnapRaw?.[0] || null;
  const eloSnapsToday = (daySnaps || []).filter((sn) => typeof sn.ranked_elo === 'number');
  const startElo =
    prevSnap && typeof prevSnap.ranked_elo === 'number'
      ? prevSnap.ranked_elo
      : (eloSnapsToday.length ? eloSnapsToday[0].ranked_elo : null);
  const endElo = eloSnapsToday.length ? eloSnapsToday[eloSnapsToday.length - 1].ranked_elo : startElo;
  const snapEloDelta = startElo !== null && endElo !== null ? endElo - startElo : null;
  const autoEloDelta = hasAnySeriesElo ? seriesEloSum : snapEloDelta;

  const adjustment = adjRaw?.[0] || null;
  const finalEloDelta =
    adjustment && typeof adjustment.elo_override === 'number'
      ? adjustment.elo_override
      : autoEloDelta;

  // 统计最近日期的“大局”数量
  const dateSummaryMap = {};
  const seenSeriesByDate = {};
  for (const row of recentDaysRaw || []) {
    if (scope === 'ranked' && !row.is_ranked) continue;
    const d = row.battle_date_cst;
    const sid = row.series_id || `${d}_${row.result}`;
    const key = `${d}__${sid}`;
    if (seenSeriesByDate[key]) continue;
    seenSeriesByDate[key] = true;

    if (!dateSummaryMap[d]) dateSummaryMap[d] = { date: d, total: 0, wins: 0, losses: 0 };
    dateSummaryMap[d].total++;
    const out = row.series_outcome || row.result;
    if (out === 'victory') dateSummaryMap[d].wins++;
    else if (out === 'defeat') dateSummaryMap[d].losses++;
  }
  const activeDates = Object.values(dateSummaryMap)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 14);

  const dayAgg = aggregateBySeries(daySeries);

  // 当前赛季实时大局进度
  const currentSeasonKey = getTodayCst().slice(0, 7);
  const currentSeasonBattles = await sbSelectAll(
    'battles',
    `player_tag=eq.${encodeURIComponent(tag)}&season_key=eq.${encodeURIComponent(currentSeasonKey)}&is_ranked=eq.true&order=battle_time.asc`
  );
  const currentSeasonSeries = groupBattlesIntoSeries(currentSeasonBattles, null, null);
  let curWins = 0, curLosses = 0;
  for (const s of currentSeasonSeries) {
    if (s.outcome === 'victory') curWins++;
    else if (s.outcome === 'defeat') curLosses++;
  }
  const curSeasonAgg = aggregateBySeries(currentSeasonSeries);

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
      total: daySeries.length, // 大局总数
      smallRoundsTotal: daySeries.reduce((acc, s) => acc + (s.rounds?.length || 1), 0),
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
      topBrawlers: dayAgg.topBrawlers.slice(0, 5),
      topTeammates: dayAgg.topTeammates.slice(0, 5),
    },
    daySeries,
    activeDates,
    currentSeason: {
      seasonKey: currentSeasonKey,
      total: currentSeasonSeries.length, // 本季排位大局数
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

  const yearSeries = groupBattlesIntoSeries(yearBattles, null, null);

  const recordedDurationSec = yearSeries.reduce((acc, s) => acc + (s.duration || 0), 0);
  const recordedHours = Number((recordedDurationSec / 3600).toFixed(1));
  const baselineHours =
    profile && profile.baseline_year === year && Number(profile.baseline_play_hours) > 0
      ? Number(profile.baseline_play_hours)
      : 0;
  const totalYearHours = Number((recordedHours + baselineHours).toFixed(1));

  const currentTrophies = livePlayer?.trophies ?? profile?.last_trophies ?? 0;
  const earliestSnapTrophies = yearSnaps.length ? yearSnaps[0].trophies : null;
  const baselineTrophies =
    profile && profile.baseline_year === year && typeof profile.baseline_trophies === 'number'
      ? profile.baseline_trophies
      : earliestSnapTrophies;
  const trophyGain = baselineTrophies !== null ? currentTrophies - baselineTrophies : null;

  let wins = 0, losses = 0, draws = 0, mvpCount = 0, rankedTotal = 0, rankedWins = 0, rankedLosses = 0;
  const hourly = Array(24).fill(0);
  const modeCounts = {};
  const seasonLiveMap = {};

  for (const s of yearSeries) {
    if (s.outcome === 'victory') wins++;
    else if (s.outcome === 'defeat') losses++;
    else draws++;
    if (s.is_star_player) mvpCount++;
    if (typeof s.battle_hour_cst === 'number' && s.battle_hour_cst >= 0 && s.battle_hour_cst < 24) {
      hourly[s.battle_hour_cst]++;
    }
    const m = s.mode || 'unknown';
    modeCounts[m] = (modeCounts[m] || 0) + 1;

    if (s.is_ranked) {
      rankedTotal++;
      if (s.outcome === 'victory') rankedWins++;
      else if (s.outcome === 'defeat') rankedLosses++;

      const sk = s.season_key || s.battle_date_cst.slice(0, 7);
      if (!seasonLiveMap[sk]) {
        seasonLiveMap[sk] = { season_key: sk, season_title: `${sk.replace('-', '年')}月 排位赛季`, total_matches: 0, wins: 0, losses: 0, peak_elo: null, end_elo: null, peak_rank_name: null, source: 'auto' };
      }
      seasonLiveMap[sk].total_matches++;
      if (s.outcome === 'victory') seasonLiveMap[sk].wins++;
      else if (s.outcome === 'defeat') seasonLiveMap[sk].losses++;
    }
  }

  for (const sn of yearSnaps) {
    if (typeof sn.ranked_elo !== 'number') continue;
    const sk = sn.snap_date_cst.slice(0, 7);
    if (!seasonLiveMap[sk]) {
      seasonLiveMap[sk] = { season_key: sk, season_title: `${sk.replace('-', '年')}月 排位赛季`, total_matches: 0, wins: 0, losses: 0, peak_elo: sn.ranked_elo, end_elo: sn.ranked_elo, peak_rank_name: sn.ranked_rank_name, source: 'auto' };
    } else {
      if (seasonLiveMap[sk].peak_elo === null || sn.ranked_elo > seasonLiveMap[sk].peak_elo) {
        seasonLiveMap[sk].peak_elo = sn.ranked_elo;
        seasonLiveMap[sk].peak_rank_name = sn.ranked_rank_name || seasonLiveMap[sk].peak_rank_name;
      }
      seasonLiveMap[sk].end_elo = sn.ranked_elo;
    }
  }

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

  const agg = aggregateBySeries(yearSeries);

  const activeDaysCount = agg.dailySummary.length;
  const bestDay = [...agg.dailySummary].sort((a, b) => (b.wins - b.losses) - (a.wins - a.losses) || b.wins - a.wins)[0] || null;
  const worstDay = [...agg.dailySummary].sort((a, b) => (a.wins - a.losses) - (b.wins - b.losses) || b.losses - a.losses)[0] || null;

  let peakHour = 21;
  let peakHourGames = 0;
  hourly.forEach((c, h) => {
    if (c > peakHourGames) { peakHourGames = c; peakHour = h; }
  });

  const snapByDay = {};
  for (const sn of yearSnaps) snapByDay[sn.snap_date_cst] = sn;
  const trophyTrend = Object.values(snapByDay)
    .sort((a, b) => a.snap_date_cst.localeCompare(b.snap_date_cst))
    .map((sn) => ({ date: sn.snap_date_cst, trophies: sn.trophies, rankedElo: sn.ranked_elo }));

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
      peakRankedName: livePlayer?.highestAllTimeRankedRankName || profile?.last_ranked_name || '-',
      peakRankedElo: livePlayer?.highestAllTimeRankedElo || profile?.last_ranked_elo || null,
    },
    metrics: {
      recordedMatches: yearSeries.length, // 大局总数
      recordedSmallRounds: yearBattles.length,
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
