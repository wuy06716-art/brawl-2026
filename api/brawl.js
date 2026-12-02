// Vercel Serverless Unified API: /api/brawl (v13)
// 升级：
// 1. 胜率神图与克星图严格互斥（绝不把 100% 胜率地图放进克星图）
// 2. 当前赛季排位分数走势图（eloTrend）
// 3. 历史排位赛季自动统一为官方 Sxx 赛季周期（每月第三个周四 17:00 CST），支持清理旧月度记录
// 4. 年终报告完整解析官方 API 全量字段（含 2026 新增 fame/prestige/hyperCharges/buffies/maxWinStreak/expLevel 等）并提供智能年度场次与时长估算

const crypto = require('crypto');

const PROXY_BASE = 'https://bsproxy.royaleapi.dev/v1';
const CST_OFFSET_MS = 8 * 3600 * 1000;

// ---------- 官方排位赛季精确日历（每月第三个周四 09:00 UTC / 17:00 北京时间换季） ----------

function getThirdThursdayUtc(year, month1Based) {
  const firstDay = new Date(Date.UTC(year, month1Based - 1, 1, 9, 0, 0));
  const dow = firstDay.getUTCDay();
  const offsetToFirstThu = (4 - dow + 7) % 7;
  const thirdThuDate = 1 + offsetToFirstThu + 14;
  return new Date(Date.UTC(year, month1Based - 1, thirdThuDate, 9, 0, 0));
}

function getRankedSeasonByDate(dateObj) {
  const dt = dateObj instanceof Date ? dateObj : new Date(dateObj);
  const cst = new Date(dt.getTime() + CST_OFFSET_MS);
  let y = cst.getUTCFullYear();
  let m = cst.getUTCMonth() + 1;

  let startUtc = getThirdThursdayUtc(y, m);
  if (dt.getTime() < startUtc.getTime()) {
    m -= 1;
    if (m < 1) { m = 12; y -= 1; }
    startUtc = getThirdThursdayUtc(y, m);
  }

  let ny = y, nm = m + 1;
  if (nm > 12) { nm = 1; ny += 1; }
  const endUtc = getThirdThursdayUtc(ny, nm);

  const seasonNum = (y - 2026) * 12 + m + 40;
  const key = `S${seasonNum}`;
  const startCst = new Date(startUtc.getTime() + CST_OFFSET_MS).toISOString().slice(0, 10);
  const endCst = new Date(endUtc.getTime() + CST_OFFSET_MS).toISOString().slice(0, 10);
  const totalDays = Math.max(1, Math.round((endUtc.getTime() - startUtc.getTime()) / 86400000));
  const elapsedDays = Math.max(0, Math.min(totalDays, Math.floor((Date.now() - startUtc.getTime()) / 86400000)));
  const daysLeft = Math.max(0, Math.ceil((endUtc.getTime() - Date.now()) / 86400000));

  return {
    seasonNum,
    key,
    title: `第 ${seasonNum} 赛季 (${startCst.slice(5).replace('-', '/')} – ${endCst.slice(5).replace('-', '/')})`,
    shortTitle: `S${seasonNum} 赛季`,
    startIso: startUtc.toISOString(),
    endIso: endUtc.toISOString(),
    startDateCst: startCst,
    endDateCst: endCst,
    totalDays,
    elapsedDays,
    daysLeft,
  };
}

function getRankedSeasonByKey(seasonKey) {
  if (/^S(\d+)$/i.test(seasonKey || '')) {
    const num = Number(RegExp.$1);
    const totalMonths = num - 40;
    const y = 2026 + Math.floor((totalMonths - 1) / 12);
    const m = ((totalMonths - 1) % 12 + 12) % 12 + 1;
    const mid = new Date(getThirdThursdayUtc(y, m).getTime() + 7 * 86400000);
    return getRankedSeasonByDate(mid);
  }
  if (/^(\d{4})-(\d{2})$/.test(seasonKey || '')) {
    // 兼容旧版 YYYY-MM，按该月 1 号所处的官方赛季转换（如 2026-12-01 属于 S51）
    const y = Number(RegExp.$1);
    const m = Number(RegExp.$2);
    const d1 = new Date(Date.UTC(y, m - 1, 2, 12, 0, 0));
    return getRankedSeasonByDate(d1);
  }
  return getRankedSeasonByDate(new Date());
}

// ---------- 通用工具 ----------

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
  const season = getRankedSeasonByDate(dateObj);
  return { dateStr, hour, seasonKey: season.key };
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
    JSON.stringify({ tag, exp: Date.now() + 365 * 24 * 3600 * 1000 })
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

// ---------- Brawl Stars API 抓取与全量字段解析 ----------

async function fetchPlayerOnly(tag) {
  const apiKey = (process.env.BRAWL_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('服务端未配置 BRAWL_API_KEY 环境变量。');
    err.status = 500;
    throw err;
  }
  const encoded = encodeURIComponent(tag);
  const resp = await fetch(`${PROXY_BASE}/players/${encoded}`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
  });
  if (!resp.ok) {
    const st = resp.status;
    let msg = `官方接口返回错误 (${st})`;
    if (st === 404) msg = `未找到标签 ${tag}（仅支持国际服）`;
    else if (st === 403) msg = 'API Key 鉴权失败 (403)，请确认白名单 IP 为 45.79.218.79';
    else if (st === 503) msg = 'Supercell 服务器正在维护';
    const err = new Error(msg);
    err.status = st;
    throw err;
  }
  return await resp.json();
}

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
    if (st === 404) msg = `未找到标签 ${tag}（仅支持国际服）`;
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

function extractRankedMeta(player) {
  if (!player) return {};
  return {
    rankedElo: typeof player.rankedElo === 'number' ? player.rankedElo : null,
    rankedRank: typeof player.rankedRank === 'number' ? player.rankedRank : null,
    rankedRankName: player.rankedRankName || null,
    highestSeasonRankedElo: typeof player.highestSeasonRankedElo === 'number' ? player.highestSeasonRankedElo : null,
    highestSeasonRankedRank: typeof player.highestSeasonRankedRank === 'number' ? player.highestSeasonRankedRank : null,
    highestSeasonRankedRankName: player.highestSeasonRankedRankName || null,
    highestAllTimeRankedElo: typeof player.highestAllTimeRankedElo === 'number' ? player.highestAllTimeRankedElo : null,
    highestAllTimeRankedRank: typeof player.highestAllTimeRankedRank === 'number' ? player.highestAllTimeRankedRank : null,
    highestAllTimeRankedRankName: player.highestAllTimeRankedRankName || null,
    rankedSeasonId: player.rankedSeasonId ?? player.rankedSeason ?? null,
    fame: typeof player.fame === 'number' ? player.fame : null,
    fameTierName: player.fameTierName || null,
    totalPrestigeLevel: typeof player.totalPrestigeLevel === 'number' ? player.totalPrestigeLevel : 0,
    expLevel: typeof player.expLevel === 'number' ? player.expLevel : 0,
    expPoints: typeof player.expPoints === 'number' ? player.expPoints : 0,
  };
}

function extractAccountRichStats(player) {
  if (!player) return null;
  const brawlers = Array.isArray(player.brawlers) ? player.brawlers : [];
  const v3Wins = player['3vs3Victories'] || 0;
  const soloWins = player.soloVictories || 0;
  const duoWins = player.duoVictories || 0;
  const totalWins = v3Wins + soloWins + duoWins;

  let maxPowerCount = 0;
  let hyperChargeCount = 0;
  let starPowerCount = 0;
  let gadgetCount = 0;
  let gearCount = 0;
  let tier1kCount = 0;
  let buffieCount = 0;
  let prestigeBrawlerCount = 0;
  let maxWinStreakBrawler = null;
  let activeWinStreakBrawler = null;

  for (const b of brawlers) {
    if ((b.power || 0) >= 11) maxPowerCount++;
    if ((b.highestTrophies || 0) >= 1000) tier1kCount++;
    if (Array.isArray(b.hyperCharges)) hyperChargeCount += b.hyperCharges.length;
    if (Array.isArray(b.starPowers)) starPowerCount += b.starPowers.length;
    if (Array.isArray(b.gadgets)) gadgetCount += b.gadgets.length;
    if (Array.isArray(b.gears)) gearCount += b.gears.length;
    if ((b.prestigeLevel || 0) > 0) prestigeBrawlerCount++;
    if (b.buffies && typeof b.buffies === 'object') {
      if (b.buffies.gadget) buffieCount++;
      if (b.buffies.starPower) buffieCount++;
      if (b.buffies.hyperCharge) buffieCount++;
    }
    if ((b.maxWinStreak || 0) > (maxWinStreakBrawler?.streak || 0)) {
      maxWinStreakBrawler = { id: b.id, name: b.name, streak: b.maxWinStreak, highestTrophies: b.highestTrophies || 0 };
    }
    if ((b.currentWinStreak || 0) > (activeWinStreakBrawler?.streak || 0)) {
      activeWinStreakBrawler = { id: b.id, name: b.name, streak: b.currentWinStreak };
    }
  }

  const estCareer3v3Matches = Math.round(v3Wins / 0.52);
  const estCareerShowdownMatches = Math.round((soloWins + duoWins) / 0.46);
  const estCareerMatches = estCareer3v3Matches + estCareerShowdownMatches;
  const estCareerHours = Number(((estCareer3v3Matches * 2.35 + estCareerShowdownMatches * 2.75) / 60).toFixed(1));

  const expLv = player.expLevel || 100;
  const estAccountYears = Math.max(1.0, Math.min(4.8, expLv / 75));
  const estYearShare = Math.min(0.85, Math.max(0.22, 1 / estAccountYears));
  const estYearMatches = Math.round(estCareerMatches * estYearShare);
  const estYearHours = Number((estCareerHours * estYearShare).toFixed(1));
  const estYear3v3Wins = Math.round(v3Wins * estYearShare);
  const estYearShowdownWins = Math.round((soloWins + duoWins) * estYearShare);

  return {
    brawlerCount: brawlers.length,
    maxPowerCount,
    hyperChargeCount,
    starPowerCount,
    gadgetCount,
    gearCount,
    tier1kCount,
    buffieCount,
    prestigeBrawlerCount,
    totalPrestigeLevel: player.totalPrestigeLevel || 0,
    fame: typeof player.fame === 'number' ? player.fame : null,
    fameTierName: player.fameTierName || null,
    expLevel: player.expLevel || 0,
    expPoints: player.expPoints || 0,
    v3Wins,
    soloWins,
    duoWins,
    totalWins,
    maxWinStreakBrawler,
    activeWinStreakBrawler,
    estCareerMatches,
    estCareerHours,
    estYearMatches,
    estYearHours,
    estYear3v3Wins,
    estYearShowdownWins,
    estYearSharePct: Math.round(estYearShare * 100),
  };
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
          brawler_id: p.brawler?.id || null,
          power: p.brawler?.power || null,
          trophies: p.brawler?.trophies || null,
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
      } else if (p.tag && opponents.length < 9) {
        opponents.push({
          tag: p.tag || '',
          name: p.name || p.tag || '未知',
          brawler: p.brawler?.name || '',
          brawler_id: p.brawler?.id || null,
          power: p.brawler?.power || null,
          trophies: p.brawler?.trophies || null,
        });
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

// 排位赛三局两胜（BO3）自动合并为 1 局
function groupBattlesIntoSeries(rawBattles, currentRankedElo, prevRankedElo) {
  const sortedAsc = [...rawBattles].sort((a, b) => new Date(a.battle_time).getTime() - new Date(b.battle_time).getTime());
  const seriesList = [];
  let current = null;

  for (let i = 0; i < sortedAsc.length; i++) {
    const b = sortedAsc[i];
    const ts = new Date(b.battle_time).getTime();

    if (!b.is_ranked) {
      const sid = `ladder_${ts}_${i}`;
      seriesList.push({
        series_id: sid,
        is_ranked: false,
        battle_time: b.battle_time,
        end_time: b.battle_time,
        battle_date_cst: b.battle_date_cst,
        battle_hour_cst: b.battle_hour_cst,
        season_key: getRankedSeasonByDate(new Date(b.battle_time)).key,
        mode: b.mode,
        map: b.map,
        outcome: b.result || 'draw',
        wins: b.result === 'victory' ? 1 : 0,
        losses: b.result === 'defeat' ? 1 : 0,
        draws: b.result === 'draw' ? 1 : 0,
        score_text: b.result === 'victory' ? '1 : 0' : (b.result === 'defeat' ? '0 : 1' : '0 : 0'),
        elo_change: null,
        trophy_change: b.trophy_change,
        duration: b.duration || 120,
        is_star_player: Boolean(b.is_star_player),
        brawler_id: b.brawler_id,
        brawler_name: b.brawler_name,
        teammates: b.teammates || [],
        opponents: b.opponents || [],
        rounds: [b],
      });
      continue;
    }

    const gapMinutes = current ? (ts - current._lastTs) / 60000 : Infinity;
    const seriesFinished = current && (current.wins >= 2 || current.losses >= 2 || current.rounds.length >= 3);
    const sameSeries = current && !seriesFinished && gapMinutes <= 22 && current.map === b.map;

    if (!sameSeries) {
      current = {
        series_id: b.series_id || `bo3_${ts}_${i}`,
        is_ranked: true,
        battle_time: b.battle_time,
        end_time: b.battle_time,
        battle_date_cst: b.battle_date_cst,
        battle_hour_cst: b.battle_hour_cst,
        season_key: getRankedSeasonByDate(new Date(b.battle_time)).key,
        mode: b.mode,
        map: b.map,
        outcome: 'in_progress',
        wins: 0,
        losses: 0,
        draws: 0,
        score_text: '0 : 0',
        elo_change: typeof b.series_elo_change === 'number' ? b.series_elo_change : null,
        trophy_change: null,
        duration: 0,
        is_star_player: false,
        brawler_id: b.brawler_id,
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
    if (b.brawler_id) current.brawler_id = b.brawler_id;
    if (b.brawler_name) current.brawler_name = b.brawler_name;
    if (Array.isArray(b.teammates) && b.teammates.length) current.teammates = b.teammates;
    if (Array.isArray(b.opponents) && b.opponents.length) current.opponents = b.opponents;
    if (typeof b.series_elo_change === 'number') current.elo_change = b.series_elo_change;

    if (b.result === 'victory') current.wins++;
    else if (b.result === 'defeat') current.losses++;
    else current.draws++;

    // 以最后一小局结束的北京时间日期作为整场 BO3 的归属日，避免跨 0 点把一局 BO3 劈成两半
    current.battle_date_cst = b.battle_date_cst;
    current.battle_hour_cst = b.battle_hour_cst;

    current.score_text = `${current.wins} : ${current.losses}`;
    if (current.wins >= 2) current.outcome = 'victory';
    else if (current.losses >= 2) current.outcome = 'defeat';
    else if (current.rounds.length >= 3) {
      current.outcome = current.wins > current.losses ? 'victory' : (current.losses > current.wins ? 'defeat' : 'draw');
    } else {
      current.outcome = current.wins > current.losses ? 'victory' : (current.losses > current.wins ? 'defeat' : 'in_progress');
    }
  }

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
  const rm = extractRankedMeta(player);

  const brawlers = Array.isArray(player.brawlers) ? player.brawlers : [];
  const maxPowerCount = brawlers.filter((b) => (b.power || 0) >= 11).length;
  const hyperCount = brawlers.reduce(
    (acc, b) => acc + (Array.isArray(b.hyperCharges) ? b.hyperCharges.length : 0),
    0
  );

  const rankedElo = rm.rankedElo ?? rm.highestSeasonRankedElo;
  const rankedName = rm.rankedRankName || rm.highestSeasonRankedRankName || null;

  const prevPlayers = await sbRequest(
    `tracked_players?select=last_ranked_elo,prev_ranked_elo&player_tag=eq.${encodeURIComponent(tag)}&limit=1`
  );
  const pRow = Array.isArray(prevPlayers) && prevPlayers[0] ? prevPlayers[0] : {};
  const lastKnownElo = typeof pRow.last_ranked_elo === 'number' ? pRow.last_ranked_elo : null;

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
      headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: battleRows,
    });
  }

  // 若本次同步检测到排位分变动，强制补写到最新一场已完结排位局的末小局（仅当该局尚无分差时，绝不覆盖手动填的分）
  if (
    typeof rankedElo === 'number' &&
    typeof lastKnownElo === 'number' &&
    rankedElo !== lastKnownElo
  ) {
    const eloDeltaNow = rankedElo - lastKnownElo;
    for (let idx = groupedSeries.length - 1; idx >= 0; idx--) {
      const s = groupedSeries[idx];
      if (s.is_ranked && s.rounds && s.rounds.length > 0) {
        const lastRoundTime = s.rounds[s.rounds.length - 1].battle_time;
        try {
          await sbRequest(
            `battles?player_tag=eq.${encodeURIComponent(tag)}&battle_time=eq.${encodeURIComponent(lastRoundTime)}&series_elo_change=is.null`,
            {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: {
                series_elo_change: eloDeltaNow,
                series_outcome: s.outcome,
                raw_elo_after: rankedElo,
              },
            }
          );
        } catch (_) {}
        break;
      }
    }
  }

  const recentSnaps = await sbRequest(
    `snapshots?player_tag=eq.${encodeURIComponent(tag)}&order=captured_at.desc&limit=1`
  );
  const lastSnap = Array.isArray(recentSnaps) && recentSnaps[0] ? recentSnaps[0] : null;
  const eloChanged = typeof rankedElo === 'number' && lastSnap?.ranked_elo !== rankedElo;
  const needSnap =
    !lastSnap ||
    lastSnap.snap_date_cst !== dateStr ||
    lastSnap.trophies !== (player.trophies || 0) ||
    eloChanged;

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
        highest_season_elo: rm.highestSeasonRankedElo,
        highest_alltime_elo: rm.highestAllTimeRankedElo,
        brawler_count: brawlers.length,
        max_power_count: maxPowerCount,
        hypercharge_count: hyperCount,
      },
    });
  }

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

  // 自动检测上一个官方排位赛季是否已归档
  const curSeason = getRankedSeasonByDate(now);
  const prevSeason = getRankedSeasonByKey(`S${curSeason.seasonNum - 1}`);
  try {
    const existing = await sbRequest(
      `season_reports?player_tag=eq.${encodeURIComponent(tag)}&season_key=eq.${encodeURIComponent(prevSeason.key)}&limit=1`
    );
    if (!existing || existing.length === 0) {
      const prevBattles = await sbRequest(
        `battles?player_tag=eq.${encodeURIComponent(tag)}&battle_time=gte.${encodeURIComponent(prevSeason.startIso)}&battle_time=lt.${encodeURIComponent(prevSeason.endIso)}&is_ranked=eq.true&limit=1`
      );
      if (prevBattles && prevBattles.length > 0) {
        await buildAndSaveSeasonReport(tag, prevSeason.key, prevSeason.title, '');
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

// ---------- 聚合统计（修复：神图与克星图严格互斥，绝不把 100% 胜率地图放进克星图！） ----------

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
      if (!brawlerMap[s.brawler_name].id && s.brawler_id) brawlerMap[s.brawler_name].id = s.brawler_id;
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
      if (!mapMap[key]) mapMap[key] = { key, mode: s.mode || 'unknown', map: s.map, seriesCount: 0, wins: 0, losses: 0 };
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
  const topTeammates = wit