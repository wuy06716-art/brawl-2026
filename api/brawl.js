// Vercel Serverless Unified API: /api/brawl (v28 - 对称电竞战报 DPS/KDA/全额伤害 + 赛季与单英雄 MVP率/综合KD/场均DPS)
// 升级：
// 1. 胜率神图与克星图严格互斥（绝不把 100% 胜率地图放进克星图）
// 2. 当前赛季排位分数走势图（eloTrend）
// 3. 历史排位赛季自动统一为官方 Sxx 赛季周期（每月第三个周四 17:00 CST），支持清理旧月度记录
// 4. 年终报告完整解析官方 API 全量字段（含 2026 新增 fame/prestige/hyperCharges/buffies/maxWinStreak/expLevel 等）并提供智能年度场次与时长估算

const crypto = require('crypto');

const PROXY_BASE = 'https://bsproxy.royaleapi.dev/v1';
const CST_OFFSET_MS = 8 * 3600 * 1000;

// ---------- 官方排位赛季精确日历（默认官方日历 + 约 30 天预估；手动调整仅单向生效于对应赛季并向后顺推，绝不倒改历史赛季） ----------

const SEASON_DURATION_MS = 30 * 86400000; // 未自定义时的默认预估长度（约 30 天）
const REST_DURATION_MS = 1 * 86400000;    // 赛季间休赛 1 天

function getThirdThursdayUtc(year, month1Based) {
  const firstDay = new Date(Date.UTC(year, month1Based - 1, 1, 9, 0, 0));
  const dow = firstDay.getUTCDay();
  const offsetToFirstThu = (4 - dow + 7) % 7;
  const thirdThuDate = 1 + offsetToFirstThu + 14;
  return new Date(Date.UTC(year, month1Based - 1, thirdThuDate, 9, 0, 0));
}

function getDefaultSeasonStartUtcByNum(seasonNum) {
  const totalMonths = seasonNum - 40;
  const y = 2026 + Math.floor((totalMonths - 1) / 12);
  const m = ((totalMonths - 1) % 12 + 12) % 12 + 1;
  return getThirdThursdayUtc(y, m);
}

// 默认官方日历：每月第三个周四 17:00 CST 开季，次月第三个周四前 1 天结束（自然 28~35 天连续衔接，无空窗）
function getDefaultSeasonBoundsByNum(seasonNum) {
  const startUtc = getDefaultSeasonStartUtcByNum(seasonNum);
  const nextStartUtc = getDefaultSeasonStartUtcByNum(seasonNum + 1);
  const restEndUtc = nextStartUtc;
  const endUtc = new Date(nextStartUtc.getTime() - REST_DURATION_MS);
  return { startUtc, endUtc, restEndUtc };
}

// 根据单个结束时间反推它归属的赛季编号（匹配开季早于该结束点至少 10 天的最近赛季，兼容 20~45 天任意赛季长度）
function guessSeasonNumForEndMs(endMs) {
  const cst = new Date(endMs + CST_OFFSET_MS);
  const approxNum = (cst.getUTCFullYear() - 2026) * 12 + (cst.getUTCMonth() + 1) + 40;
  for (let n = approxNum + 2; n >= approxNum - 3; n--) {
    const startMs = getDefaultSeasonStartUtcByNum(n).getTime();
    if (endMs >= startMs + 10 * 86400000) return n;
  }
  return approxNum;
}

// 统一解析赛季自定义配置：同时兼容旧版单个 ISO 字符串与新版按赛季分存的 { seasonEnds: { S51: ..., S52: ... } }
function normalizeSeasonConfig(cfg) {
  const map = {};
  if (!cfg) return map;
  if (typeof cfg === 'string') {
    const ms = new Date(cfg).getTime();
    if (!isNaN(ms)) map[guessSeasonNumForEndMs(ms)] = new Date(ms).toISOString();
    return map;
  }
  if (typeof cfg === 'object') {
    const rawEnds = cfg.seasonEnds && typeof cfg.seasonEnds === 'object' ? cfg.seasonEnds : null;
    if (rawEnds) {
      for (const [k, v] of Object.entries(rawEnds)) {
        const m = /^S?(\d+)$/i.exec(String(k || '').trim());
        const ms = v ? new Date(v).getTime() : NaN;
        if (m && !isNaN(ms)) map[Number(m[1])] = new Date(ms).toISOString();
      }
    }
    if (!Object.keys(map).length && cfg.customSeasonEndIso) {
      const ms = new Date(cfg.customSeasonEndIso).getTime();
      if (!isNaN(ms)) map[guessSeasonNumForEndMs(ms)] = new Date(ms).toISOString();
    }
  }
  return map;
}

// 核心：仅单向向前顺推，绝不因修改当前季结束时间而倒推改写本季开季或历史赛季！
function getSeasonBoundsByNum(num, seasonConfig = null) {
  const endsMap = normalizeSeasonConfig(seasonConfig);
  const customNums = Object.keys(endsMap).map(Number).filter(Number.isFinite).sort((a, b) => a - b);

  // 目标赛季早于最早自定义赛季（或无自定义）时，直接走默认官方日历
  if (!customNums.length || num < customNums[0]) {
    const def = getDefaultSeasonBoundsByNum(num);
    return { ...def, customEndIso: null };
  }

  // 从最早的自定义赛季起逐季向前推算：
  // 1) 每季开季 = 上一季结束 + 1 天休赛（最早自定义赛季保持其默认官方开季时间）
  // 2) 若本季有手动调整的结束时间则严格以手动为准（不锁死 30 天）；否则按约 30 天预估
  const firstCustom = customNums[0];
  let bounds = null;
  for (let n = firstCustom; n <= num; n++) {
    const startUtc = n === firstCustom
      ? getDefaultSeasonStartUtcByNum(n)
      : bounds.restEndUtc;
    const overrideIso = endsMap[n] || null;
    const overrideMs = overrideIso ? new Date(overrideIso).getTime() : NaN;
    let endUtc;
    let usedCustom = null;
    if (overrideIso && !isNaN(overrideMs) && overrideMs > startUtc.getTime() + 3600000) {
      endUtc = new Date(overrideMs);
      usedCustom = overrideIso;
    } else {
      endUtc = new Date(startUtc.getTime() + SEASON_DURATION_MS);
    }
    const restEndUtc = new Date(endUtc.getTime() + REST_DURATION_MS);
    bounds = { startUtc, endUtc, restEndUtc, customEndIso: usedCustom };
  }
  return bounds;
}

function buildSeasonPayload(seasonNum, startUtc, endUtc, restEndUtc, refNowMs, customEndIso) {
  const isRestPeriod = refNowMs >= endUtc.getTime() && refNowMs < restEndUtc.getTime();
  const key = `S${seasonNum}`;
  const startCstDt = new Date(startUtc.getTime() + CST_OFFSET_MS);
  const endCstDt = new Date(endUtc.getTime() + CST_OFFSET_MS);
  const restEndCstDt = new Date(restEndUtc.getTime() + CST_OFFSET_MS);
  const startCst = startCstDt.toISOString().slice(0, 10);
  const endCst = endCstDt.toISOString().slice(0, 10);
  const startHmCst = startCstDt.toISOString().slice(11, 16);
  const endHmCst = endCstDt.toISOString().slice(11, 16);
  const restEndHmCst = restEndCstDt.toISOString().slice(11, 16);

  const nowReal = Date.now();
  const totalDays = Math.max(1, Math.round((endUtc.getTime() - startUtc.getTime()) / 86400000));
  const elapsedDays = Math.max(0, Math.min(totalDays, Math.floor((nowReal - startUtc.getTime()) / 86400000)));
  const daysLeft = isRestPeriod
    ? 0
    : Math.max(0, Math.ceil((endUtc.getTime() - nowReal) / 86400000));
  const restHoursLeft = isRestPeriod
    ? Math.max(1, Math.ceil((restEndUtc.getTime() - nowReal) / 3600000))
    : 0;

  const nextStartUtc = restEndUtc;
  const nextEndUtc = new Date(restEndUtc.getTime() + SEASON_DURATION_MS);

  return {
    seasonNum,
    key,
    title: `第 ${seasonNum} 赛季 (${startCst.slice(5).replace('-', '/')} – ${endCst.slice(5).replace('-', '/')})`,
    shortTitle: `S${seasonNum} 赛季`,
    startIso: startUtc.toISOString(),
    endIso: endUtc.toISOString(),
    restEndIso: restEndUtc.toISOString(),
    nextStartIso: nextStartUtc.toISOString(),
    nextEndIso: nextEndUtc.toISOString(),
    isRestPeriod,
    restHoursLeft,
    customEndIso: customEndIso || null,
    startDateCst: startCst,
    endDateCst: endCst,
    startHmCst,
    endHmCst,
    restEndHmCst,
    totalDays,
    elapsedDays,
    daysLeft,
  };
}

function getRankedSeasonByDate(dateObj, seasonConfig = null) {
  const dt = dateObj instanceof Date ? dateObj : new Date(dateObj);
  const nowMs = dt.getTime();
  const cst = new Date(nowMs + CST_OFFSET_MS);
  const approxNum = (cst.getUTCFullYear() - 2026) * 12 + (cst.getUTCMonth() + 1) + 40;

  for (let n = approxNum - 3; n <= approxNum + 3; n++) {
    const b = getSeasonBoundsByNum(n, seasonConfig);
    if (nowMs >= b.startUtc.getTime() && nowMs < b.restEndUtc.getTime()) {
      return buildSeasonPayload(n, b.startUtc, b.endUtc, b.restEndUtc, nowMs, b.customEndIso);
    }
  }
  const fallback = getSeasonBoundsByNum(approxNum, seasonConfig);
  return buildSeasonPayload(approxNum, fallback.startUtc, fallback.endUtc, fallback.restEndUtc, nowMs, fallback.customEndIso);
}

function getRankedSeasonByKey(seasonKey, seasonConfig = null, explicitEndIso = null) {
  let num = null;
  if (/^S(\d+)$/i.test(seasonKey || '')) {
    num = Number(RegExp.$1);
  } else if (/^(\d{4})-(\d{2})$/.test(seasonKey || '')) {
    const y = Number(RegExp.$1);
    const m = Number(RegExp.$2);
    num = getRankedSeasonByDate(new Date(Date.UTC(y, m - 1, 2, 12, 0, 0))).seasonNum;
  } else {
    return getRankedSeasonByDate(new Date(), seasonConfig);
  }

  const b = getSeasonBoundsByNum(num, seasonConfig);
  if (explicitEndIso) {
    const candMs = new Date(explicitEndIso).getTime();
    const startMs = b.startUtc.getTime();
    if (!isNaN(candMs) && candMs > startMs) {
      return buildSeasonPayload(
        num,
        new Date(startMs),
        new Date(candMs),
        new Date(candMs + REST_DURATION_MS),
        Date.now(),
        explicitEndIso
      );
    }
  }
  return buildSeasonPayload(num, b.startUtc, b.endUtc, b.restEndUtc, Date.now(), b.customEndIso);
}

// ---------- 通用工具 ----------

// 关注列表持久化：优先读写独立表 followed_players，若尚未建表则回退读写 tracked_players.followed_tags
const DEFAULT_DEV_TAG = '#2G9CPYC2Y9';
function isDeveloperTag(tag) {
  const norm = cleanPlayerTag(tag);
  if (!norm) return false;
  const envAdmin = cleanPlayerTag(process.env.ADMIN_TAG || DEFAULT_DEV_TAG);
  return norm === envAdmin || norm === DEFAULT_DEV_TAG;
}

const LIVE_PROFILE_CACHE_DATE = '1970-01-03';

async function getLiveProfileCache(tag) {
  if (!tag || !isDbConfigured()) return null;
  try {
    const rows = await sbRequest(
      `daily_adjustments?select=note&player_tag=eq.${encodeURIComponent(tag)}&date_cst=eq.${LIVE_PROFILE_CACHE_DATE}&limit=1`
    );
    const raw = rows?.[0]?.note || '';
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

async function saveLiveProfileCache(tag, livePlayer) {
  if (!tag || !livePlayer || !isDbConfigured()) return false;
  try {
    const rawBrawlers = Array.isArray(livePlayer.brawlers) ? livePlayer.brawlers : [];
    const payload = {
      name: livePlayer.name || tag,
      iconId: livePlayer.icon?.id || 28000000,
      clubName: livePlayer.club?.name || '',
      trophies: livePlayer.trophies || 0,
      highestTrophies: livePlayer.highestTrophies || 0,
      rankedMeta: extractRankedMeta(livePlayer),
      accountStats: extractAccountRichStats(livePlayer),
      topByTrophies: [...rawBrawlers]
        .sort((a, b) => (b.highestTrophies - a.highestTrophies) || (b.trophies - a.trophies))
        .slice(0, 6)
        .map((b) => ({
          id: b.id, name: b.name, trophies: b.trophies, highestTrophies: b.highestTrophies,
          power: b.power, maxWinStreak: b.maxWinStreak || 0, prestigeLevel: b.prestigeLevel || 0,
          hasHyper: Array.isArray(b.hyperCharges) && b.hyperCharges.length > 0,
        })),
      brawlersMini: rawBrawlers.map((b) => ({
        id: b.id, name: b.name, trophies: b.trophies || 0, highestTrophies: b.highestTrophies || 0, power: b.power || 1,
      })),
      cachedAt: new Date().toISOString(),
    };
    await sbRequest('daily_adjustments?on_conflict=player_tag,date_cst', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: {
        player_tag: tag,
        date_cst: LIVE_PROFILE_CACHE_DATE,
        elo_override: null,
        note: JSON.stringify(payload),
        updated_at: payload.cachedAt,
      },
    });
    return true;
  } catch (_) {
    return false;
  }
}

function buildFallbackAccountStatsFromSnapshot(latestSnap) {
  if (!latestSnap) return null;
  const v3Wins = Number(latestSnap.v3_wins) || 0;
  const soloWins = Number(latestSnap.solo_wins) || 0;
  const duoWins = Number(latestSnap.duo_wins) || 0;
  const totalWins = v3Wins + soloWins + duoWins;
  const estCareer3v3Matches = Math.round(v3Wins / 0.52);
  const estCareerShowdownMatches = Math.round((soloWins + duoWins) / 0.46);
  const estCareerMatches = estCareer3v3Matches + estCareerShowdownMatches;
  const estCareerHours = Number(((estCareer3v3Matches * 2.35 + estCareerShowdownMatches * 2.75) / 60).toFixed(1));
  const estExpLv = totalWins > 0 ? Math.max(60, Math.min(350, Math.round(Math.sqrt(totalWins) * 2.3))) : 100;
  const estAccountYears = Math.max(1.0, Math.min(4.8, estExpLv / 75));
  const estYearShare = Math.min(0.85, Math.max(0.22, 1 / estAccountYears));
  return {
    brawlerCount: Number(latestSnap.brawler_count) || 0,
    maxPowerCount: Number(latestSnap.max_power_count) || 0,
    hyperChargeCount: Number(latestSnap.hypercharge_count) || 0,
    starPowerCount: 0, gadgetCount: 0, gearCount: 0, tier1kCount: 0, buffieCount: 0,
    prestigeBrawlerCount: 0, totalPrestigeLevel: 0, fame: null, fameTierName: null,
    expLevel: 0, expPoints: 0, v3Wins, soloWins, duoWins, totalWins,
    maxWinStreakBrawler: null, activeWinStreakBrawler: null,
    estCareerMatches, estCareerHours,
    estYearMatches: Math.round(estCareerMatches * estYearShare),
    estYearHours: Number((estCareerHours * estYearShare).toFixed(1)),
    estYear3v3Wins: Math.round(v3Wins * estYearShare),
    estYearShowdownWins: Math.round((soloWins + duoWins) * estYearShare),
    estYearSharePct: Math.round(estYearShare * 100),
    isSnapshotFallback: true,
    snapshotCapturedAt: latestSnap.captured_at || null,
  };
}

const GLOBAL_SEASON_CONFIG_TAG = '__GLOBAL_SEASON__';
const GLOBAL_SEASON_CONFIG_DATE = '1970-01-02';

async function getGlobalSeasonConfig() {
  if (!isDbConfigured()) return null;
  try {
    const rows = await sbRequest(
      `daily_adjustments?select=note&player_tag=eq.${encodeURIComponent(GLOBAL_SEASON_CONFIG_TAG)}&date_cst=eq.${GLOBAL_SEASON_CONFIG_DATE}&limit=1`
    );
    const raw = rows?.[0]?.note || '';
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const endsMap = normalizeSeasonConfig(parsed);
    const seasonEnds = {};
    for (const [k, v] of Object.entries(endsMap)) seasonEnds[`S${k}`] = v;
    const latestIso = (typeof parsed === 'object' && parsed?.customSeasonEndIso && !isNaN(new Date(parsed.customSeasonEndIso).getTime()))
      ? new Date(parsed.customSeasonEndIso).toISOString()
      : (Object.values(seasonEnds).pop() || null);
    if (!Object.keys(seasonEnds).length && !latestIso) return null;
    return { customSeasonEndIso: latestIso, seasonEnds };
  } catch (_) {
    return null;
  }
}

async function getGlobalSeasonEndIso() {
  const cfg = await getGlobalSeasonConfig();
  if (!cfg) return null;
  const cur = getRankedSeasonByDate(new Date(), cfg);
  return cur.customEndIso || cfg.customSeasonEndIso || null;
}

async function setGlobalSeasonEndIso(validIso, updatedByTag = '', targetSeasonKey = '') {
  if (!isDbConfigured()) return null;
  const nowIso = new Date().toISOString();
  let nextEnds = {};

  if (validIso) {
    const prevCfg = await getGlobalSeasonConfig();
    const prevMap = normalizeSeasonConfig(prevCfg);
    const endMs = new Date(validIso).getTime();

    // 优先绑定到当前正在进行的赛季（只要新结束时间晚于开季 1 小时且在 65 天内），绝不误改历史赛季
    let targetNum = null;
    if (/^S(\d+)$/i.test(targetSeasonKey || '')) {
      const explicitNum = Number(RegExp.$1);
      const explicitBounds = getSeasonBoundsByNum(explicitNum, prevCfg);
      if (endMs > explicitBounds.startUtc.getTime() + 3600000 && endMs < explicitBounds.startUtc.getTime() + 65 * 86400000) {
        targetNum = explicitNum;
      }
    }
    if (targetNum === null) {
      const curNow = getRankedSeasonByDate(new Date(), prevCfg);
      const curStartMs = new Date(curNow.startIso).getTime();
      if (endMs > curStartMs + 3600000 && endMs < curStartMs + 65 * 86400000) {
        targetNum = curNow.seasonNum;
      } else {
        targetNum = guessSeasonNumForEndMs(endMs);
      }
    }

    // 保留所有早于目标赛季的历史结束点，仅更新目标赛季，并清除目标赛季之后可能冲突的未来配置
    for (const [k, v] of Object.entries(prevMap)) {
      if (Number(k) < targetNum) nextEnds[`S${k}`] = v;
    }
    nextEnds[`S${targetNum}`] = validIso;
  }

  const payloadNote = JSON.stringify({
    customSeasonEndIso: validIso || null,
    seasonEnds: nextEnds,
    updatedBy: updatedByTag || '',
    updatedAt: nowIso,
  });
  await sbRequest('daily_adjustments?on_conflict=player_tag,date_cst', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: {
      player_tag: GLOBAL_SEASON_CONFIG_TAG,
      date_cst: GLOBAL_SEASON_CONFIG_DATE,
      elo_override: null,
      note: payloadNote,
      updated_at: nowIso,
    },
  });
  return { customSeasonEndIso: validIso || null, seasonEnds: nextEnds };
}

async function resolveEffectiveSeasonEndIso(playerTag = '') {
  const globalCfg = await getGlobalSeasonConfig();
  if (globalCfg) return globalCfg;
  if (!playerTag || !isDbConfigured()) return null;
  try {
    const rows = await sbRequest(
      `tracked_players?select=custom_season_end_iso&player_tag=eq.${encodeURIComponent(playerTag)}&limit=1`
    );
    const pIso = rows?.[0]?.custom_season_end_iso || null;
    return pIso && !isNaN(new Date(pIso).getTime()) ? new Date(pIso).toISOString() : null;
  } catch (_) {
    return null;
  }
}

function checkTargetEligibility(player) {
  if (!player || typeof player !== 'object') return false;
  const rm = extractRankedMeta(player);
  const allTimeName = String(rm.highestAllTimeRankedRankName || '').toUpperCase();
  const seasonName = String(rm.highestSeasonRankedRankName || '').toUpperCase();
  const curName = String(rm.rankedRankName || '').toUpperCase();
  if (allTimeName.includes('PRO') || seasonName.includes('PRO') || curName.includes('PRO')) {
    return true;
  }
  const maxRankId = Math.max(
    rm.highestAllTimeRankedRank || 0,
    rm.highestSeasonRankedRank || 0,
    rm.rankedRank || 0
  );
  if (maxRankId >= 22) return true;
  const maxElo = Math.max(
    rm.highestAllTimeRankedElo || 0,
    rm.highestSeasonRankedElo || 0,
    rm.rankedElo || 0
  );
  return maxElo >= 11500;
}

async function enrichFollowedItems(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const tags = list.map((x) => cleanPlayerTag(x.tag)).filter(Boolean);
  const metaByTag = new Map();
  if (tags.length) {
    try {
      const inClause = tags.map((t) => `"${t.replace(/"/g, '')}"`).join(',');
      const tpRows = await sbRequest(
        `tracked_players?select=player_tag,player_name,icon_id,club_name,last_trophies,last_ranked_elo,last_ranked_name,last_sync_at&player_tag=in.(${encodeURIComponent(inClause)})`
      );
      for (const r of tpRows || []) {
        const k = cleanPlayerTag(r.player_tag);
        if (k) metaByTag.set(k, r);
      }
    } catch (_) {}
  }
  return list
    .map((item) => {
      const k = cleanPlayerTag(item.tag) || item.tag;
      const m = metaByTag.get(k);
      return {
        ...item,
        tag: k,
        name: m?.player_name || item.name || k,
        iconId: m?.icon_id || item.iconId || 28000000,
        clubName: m?.club_name ?? item.clubName ?? '',
        trophies: typeof m?.last_trophies === 'number' ? m.last_trophies : null,
        rankedElo: typeof m?.last_ranked_elo === 'number' ? m.last_ranked_elo : null,
        rankedName: m?.last_ranked_name || null,
        lastSyncAt: m?.last_sync_at || null,
      };
    })
    .sort((a, b) => (b.rankedElo ?? -1) - (a.rankedElo ?? -1));
}

async function getFollowedListForOwner(ownerTag) {
  try {
    const rows = await sbRequest(
      `followed_players?select=target_tag,target_name,icon_id,club_name,created_at&owner_tag=eq.${encodeURIComponent(ownerTag)}&order=created_at.desc`
    );
    if (Array.isArray(rows)) {
      const rawList = rows.map((r) => ({
        tag: cleanPlayerTag(r.target_tag) || r.target_tag,
        name: r.target_name || r.target_tag,
        iconId: r.icon_id || 28000000,
        clubName: r.club_name || '',
        createdAt: r.created_at || null,
        storage: 'table',
      }));
      return await enrichFollowedItems(rawList);
    }
  } catch (_) {}

  try {
    const adjRows = await sbRequest(
      `daily_adjustments?select=note&player_tag=eq.${encodeURIComponent(ownerTag)}&date_cst=eq.1970-01-01&limit=1`
    );
    const noteStr = adjRows?.[0]?.note || '';
    if (noteStr) {
      const parsed = JSON.parse(noteStr);
      if (Array.isArray(parsed)) {
        const rawList = parsed.map((x) => typeof x === 'string'
          ? ({ tag: x, name: x, iconId: 28000000, clubName: '', storage: 'adj' })
          : ({ ...x, storage: 'adj' }));
        return await enrichFollowedItems(rawList);
      }
    }
  } catch (_) {}

  return [];
}

async function addFollowForOwner(ownerTag, targetInfo) {
  const tTag = cleanPlayerTag(targetInfo.tag);
  if (!tTag) throw new Error('无效的玩家标签');
  const nowIso = new Date().toISOString();
  const entry = {
    tag: tTag,
    name: String(targetInfo.name || tTag).slice(0, 60),
    iconId: Number(targetInfo.iconId) || 28000000,
    clubName: String(targetInfo.clubName || '').slice(0, 80),
    createdAt: nowIso,
  };

  try {
    await sbRequest('followed_players?on_conflict=owner_tag,target_tag', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: {
        owner_tag: ownerTag,
        target_tag: entry.tag,
        target_name: entry.name,
        icon_id: entry.iconId,
        club_name: entry.clubName,
        created_at: nowIso,
      },
    });
    return { ...entry, storage: 'table' };
  } catch (_) {
    const cur = await getFollowedListForOwner(ownerTag);
    const compactNext = [entry, ...cur.filter((x) => x.tag !== entry.tag)].map((x) => ({
      tag: x.tag,
      name: x.name,
      iconId: x.iconId || 28000000,
      clubName: x.clubName || '',
      createdAt: x.createdAt || nowIso,
    }));
    await sbRequest('daily_adjustments?on_conflict=player_tag,date_cst', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: {
        player_tag: ownerTag,
        date_cst: '1970-01-01',
        elo_override: null,
        note: JSON.stringify(compactNext),
        updated_at: nowIso,
      },
    });
    return { ...entry, storage: 'adj' };
  }
}

async function removeFollowForOwner(ownerTag, targetTag) {
  const tTag = cleanPlayerTag(targetTag) || String(targetTag || '').trim().toUpperCase();
  if (!tTag) return;

  try {
    await sbRequest(
      `followed_players?owner_tag=eq.${encodeURIComponent(ownerTag)}&target_tag=eq.${encodeURIComponent(tTag)}`,
      { method: 'DELETE', headers: { Prefer: 'return=minimal' } }
    );
  } catch (_) {}

  try {
    const cur = await getFollowedListForOwner(ownerTag);
    const compactNext = cur
      .filter((x) => (cleanPlayerTag(x.tag) || x.tag) !== tTag)
      .map((x) => ({
        tag: x.tag,
        name: x.name,
        iconId: x.iconId || 28000000,
        clubName: x.clubName || '',
        createdAt: x.createdAt || null,
      }));
    await sbRequest('daily_adjustments?on_conflict=player_tag,date_cst', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: {
        player_tag: ownerTag,
        date_cst: '1970-01-01',
        elo_override: null,
        note: JSON.stringify(compactNext),
        updated_at: new Date().toISOString(),
      },
    });
  } catch (_) {}
}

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

  // 生涯总场次 & 总时长推算（参考 Brawl Time Ninja 行业通行模型）
  // 3v3 约 52% 胜率、单局含匹配约 2.35 分钟；单/双排胜场（前4/前2）约 45% 达成率、单局约 2.75 分钟
  const estCareer3v3Matches = Math.round(v3Wins / 0.52);
  const estCareerShowdownMatches = Math.round((soloWins + duoWins) / 0.46);
  const estCareerMatches = estCareer3v3Matches + estCareerShowdownMatches;
  const estCareerHours = Number(((estCareer3v3Matches * 2.35 + estCareerShowdownMatches * 2.75) / 60).toFixed(1));

  // 2026 年度活跃占比智能推算（基于账号经验等级、总胜场规模估算账号活跃年限）
  // 经验等级越低说明账号越新，本年占比越高；老号默认按约 25%~40% 年度活跃权重估算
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

// 提取官方 /battlelog 玩家单局战斗明细（kills/deaths/damageDealt/damageTaken/healing/modeStat）
function extractPlayerBattleStats(p) {
  if (!p || typeof p !== 'object') return null;
  const raw = p.stats && typeof p.stats === 'object'
    ? p.stats
    : (p.brawler?.stats && typeof p.brawler.stats === 'object' ? p.brawler.stats : null);
  const src = raw || p;
  const toNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

  const kills = toNum(src.kills);
  const deaths = toNum(src.deaths);
  const damageDealt = toNum(src.damageDealt ?? src.damage ?? src.damageDone);
  const damageTaken = toNum(src.damageTaken ?? src.taken);
  const healing = toNum(src.healing ?? src.heal ?? src.healingDone);

  let modeStat = null;
  const rawMs = src.modeStat || (Array.isArray(src.modeStats) ? src.modeStats[0] : null);
  if (rawMs && typeof rawMs === 'object') {
    const msType = String(rawMs.type || rawMs.name || '').trim();
    const msVal = toNum(rawMs.value);
    if (msType || msVal !== null) {
      modeStat = { type: msType, value: msVal ?? 0 };
    }
  }

  if (
    kills === null &&
    deaths === null &&
    damageDealt === null &&
    damageTaken === null &&
    healing === null &&
    !modeStat
  ) {
    return null;
  }

  return { kills, deaths, damageDealt, damageTaken, healing, modeStat };
}

function rowHasAnyBattleStats(row) {
  const checkArr = (arr) => Array.isArray(arr) && arr.some((p) => p && p.stats && typeof p.stats === 'object');
  return checkArr(row?.teammates) || checkArr(row?.opponents);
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
  const starNorm = b.starPlayer?.tag ? norm(b.starPlayer.tag) : '';

  let myBrawlerId = null;
  let myBrawlerName = null;
  const teammates = [];
  const opponents = [];

  const buildEntry = (p, extra = {}) => {
    const stats = extractPlayerBattleStats(p);
    const isMvp = Boolean(starNorm && norm(p.tag) === starNorm);
    const entry = {
      tag: p.tag || '',
      name: p.name || p.tag || '未知',
      brawler: p.brawler?.name || '',
      brawler_id: p.brawler?.id || null,
      power: p.brawler?.power || null,
      trophies: p.brawler?.trophies || null,
      ...extra,
    };
    if (isMvp) entry.is_mvp = true;
    if (stats) entry.stats = stats;
    return entry;
  };

  if (Array.isArray(b.teams)) {
    for (const team of b.teams) {
      const hasMe = team.some((p) => norm(p.tag) === myNorm);
      for (const p of team) {
        if (hasMe) {
          if (norm(p.tag) === myNorm) {
            myBrawlerId = p.brawler?.id || null;
            myBrawlerName = p.brawler?.name || null;
            // 将本人条目（含 stats / is_mvp / power）以 is_me:true 存入 teammates JSONB，无需改动数据库表结构
            teammates.unshift(buildEntry(p, { is_me: true }));
          } else if (p.tag) {
            teammates.push(buildEntry(p));
          }
        } else {
          opponents.push(buildEntry(p));
        }
      }
    }
  } else if (Array.isArray(b.players)) {
    for (const p of b.players) {
      if (norm(p.tag) === myNorm) {
        myBrawlerId = p.brawler?.id || null;
        myBrawlerName = p.brawler?.name || null;
        teammates.unshift(buildEntry(p, { is_me: true }));
      } else if (p.tag && opponents.length < 9) {
        opponents.push(buildEntry(p));
      }
    }
  }

  const isStar = Boolean(starNorm && starNorm === myNorm);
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

// 辅助：将一场对局的 teammates JSONB 拆出本人（is_me）与真正队友，避免污染队友榜
function splitRoundTeamEntries(roundRow) {
  const norm = (t) => String(t || '').toUpperCase().replace(/^#/, '');
  const myNorm = norm(roundRow?.player_tag);
  const rawMates = Array.isArray(roundRow?.teammates) ? roundRow.teammates : [];
  let meEntry = null;
  const cleanMates = [];

  for (const m of rawMates) {
    if (!m) continue;
    const isMe = Boolean(m.is_me || (myNorm && norm(m.tag) === myNorm));
    if (isMe) {
      if (!meEntry) meEntry = { ...m, is_me: true };
    } else {
      cleanMates.push(m);
    }
  }

  if (!meEntry && (roundRow?.brawler_name || roundRow?.brawler_id)) {
    meEntry = {
      tag: roundRow.player_tag || '',
      name: '',
      brawler: roundRow.brawler_name || '',
      brawler_id: roundRow.brawler_id || null,
      power: null,
      trophies: null,
      is_me: true,
      is_mvp: Boolean(roundRow.is_star_player),
      stats: null,
    };
  } else if (meEntry && roundRow?.is_star_player) {
    meEntry.is_mvp = true;
  }

  const allies = meEntry ? [meEntry, ...cleanMates] : [...cleanMates];
  const enemies = Array.isArray(roundRow?.opponents) ? roundRow.opponents.map((e) => ({ ...e })) : [];
  return { meEntry, cleanMates, allies, enemies };
}

function decorateTeamWithShares(players, durationSec = 0) {
  const totals = { kills: 0, deaths: 0, damageDealt: 0, damageTaken: 0, healing: 0 };
  let hasStats = false;

  for (const p of players) {
    const st = p?.stats;
    if (!st) continue;
    hasStats = true;
    totals.kills += st.kills || 0;
    totals.deaths += st.deaths || 0;
    totals.damageDealt += st.damageDealt || 0;
    totals.damageTaken += st.damageTaken || 0;
    totals.healing += st.healing || 0;
  }

  const dur = Number(durationSec) > 0 ? Number(durationSec) : 0;
  const pct = (val, sum) => (sum > 0 && typeof val === 'number' ? Number(((val / sum) * 100).toFixed(1)) : 0);

  const list = players.map((p) => {
    const st = p?.stats || null;
    if (!st) return { ...p, stats: null };
    const k = st.kills ?? 0;
    const d = st.deaths ?? 0;
    const kd = d > 0 ? Number((k / d).toFixed(2)) : k;
    const dps = dur > 0 && typeof st.damageDealt === 'number' ? Math.round(st.damageDealt / dur) : null;
    return {
      ...p,
      stats: {
        ...st,
        kd,
        dps,
        dmgShare: pct(st.damageDealt ?? 0, totals.damageDealt),
        takenShare: pct(st.damageTaken ?? 0, totals.damageTaken),
        healShare: pct(st.healing ?? 0, totals.healing),
      },
    };
  });

  return { players: list, totals, hasStats };
}

function buildSeriesBattleStats(series) {
  const roundsRaw = Array.isArray(series?.rounds) ? series.rounds : [];
  const norm = (t) => String(t || '').toUpperCase().replace(/^#/, '');

  const allyAcc = new Map();
  const enemyAcc = new Map();

  const mergeSide = (accMap, players) => {
    for (const p of players) {
      if (!p) continue;
      const key = p.is_me ? '__ME__' : (norm(p.tag) || `B:${String(p.brawler || '').toUpperCase()}`);
      if (!accMap.has(key)) {
        accMap.set(key, {
          tag: p.tag || '',
          name: p.name || '',
          brawler: p.brawler || '',
          brawler_id: p.brawler_id || null,
          power: p.power || null,
          trophies: p.trophies || null,
          is_me: Boolean(p.is_me),
          is_mvp: Boolean(p.is_mvp),
          _hasStats: false,
          _kills: 0,
          _deaths: 0,
          _damageDealt: 0,
          _damageTaken: 0,
          _healing: 0,
          _modeType: '',
          _modeVal: 0,
          _hasModeStat: false,
        });
      }
      const item = accMap.get(key);
      if (p.name && !item.name) item.name = p.name;
      if (p.brawler && !item.brawler) item.brawler = p.brawler;
      if (p.brawler_id && !item.brawler_id) item.brawler_id = p.brawler_id;
      if (p.power && !item.power) item.power = p.power;
      if (typeof p.trophies === 'number' && p.trophies > 0) item.trophies = p.trophies;
      if (p.is_mvp) item.is_mvp = true;
      if (p.stats) {
        item._hasStats = true;
        item._kills += p.stats.kills || 0;
        item._deaths += p.stats.deaths || 0;
        item._damageDealt += p.stats.damageDealt || 0;
        item._damageTaken += p.stats.damageTaken || 0;
        item._healing += p.stats.healing || 0;
        if (p.stats.modeStat && (p.stats.modeStat.type || typeof p.stats.modeStat.value === 'number')) {
          if (!item._modeType) item._modeType = p.stats.modeStat.type || '';
          if (!item._modeType || item._modeType === (p.stats.modeStat.type || '')) {
            item._modeVal += p.stats.modeStat.value || 0;
            item._hasModeStat = true;
          }
        }
      }
    }
  };

  const finalizeAcc = (accMap) =>
    Array.from(accMap.values()).map((it) => ({
      tag: it.tag,
      name: it.name,
      brawler: it.brawler,
      brawler_id: it.brawler_id,
      power: it.power,
      trophies: it.trophies,
      is_me: it.is_me,
      is_mvp: it.is_mvp,
      stats: it._hasStats
        ? {
            kills: it._kills,
            deaths: it._deaths,
            damageDealt: it._damageDealt,
            damageTaken: it._damageTaken,
            healing: it._healing,
            modeStat: it._hasModeStat ? { type: it._modeType, value: it._modeVal } : null,
          }
        : null,
    }));

  let anyRoundHasStats = false;
  let totalDur = 0;
  const roundSnapshots = roundsRaw.map((r, rIdx) => {
    const rDur = r.duration || 0;
    totalDur += rDur;
    const { allies, enemies } = splitRoundTeamEntries(r);
    mergeSide(allyAcc, allies);
    mergeSide(enemyAcc, enemies);
    const allyDec = decorateTeamWithShares(allies, rDur);
    const enemyDec = decorateTeamWithShares(enemies, rDur);
    const rHas = allyDec.hasStats || enemyDec.hasStats;
    if (rHas) anyRoundHasStats = true;
    return {
      roundIndex: rIdx + 1,
      battle_time: r.battle_time,
      result: r.result,
      duration: rDur,
      has_stats: rHas,
      allies: allyDec.players,
      enemies: enemyDec.players,
      allyTotals: allyDec.totals,
      enemyTotals: enemyDec.totals,
    };
  });

  const overallDur = series.duration || totalDur;
  const overallAllyDec = decorateTeamWithShares(finalizeAcc(allyAcc), overallDur);
  const overallEnemyDec = decorateTeamWithShares(finalizeAcc(enemyAcc), overallDur);
  const hasStats = anyRoundHasStats || overallAllyDec.hasStats || overallEnemyDec.hasStats;
  const meOverall = overallAllyDec.players.find((p) => p.is_me) || null;

  return {
    battle_stats: {
      has_stats: hasStats,
      overall: {
        duration: overallDur,
        allies: overallAllyDec.players,
        enemies: overallEnemyDec.players,
        allyTotals: overallAllyDec.totals,
        enemyTotals: overallEnemyDec.totals,
      },
      rounds: roundSnapshots,
    },
    my_overall_stats: meOverall?.stats || null,
  };
}

// 排位赛三局两胜（BO3）自动合并为 1 局
function groupBattlesIntoSeries(rawBattles, currentRankedElo, prevRankedElo, liveBrawlers = []) {
  const brawlerMapById = new Map();
  const brawlerMapByName = new Map();
  for (const lb of Array.isArray(liveBrawlers) ? liveBrawlers : []) {
    if (lb && typeof lb.id === 'number') brawlerMapById.set(lb.id, lb);
    if (lb && lb.name) brawlerMapByName.set(String(lb.name).toUpperCase(), lb);
  }

  const sortedAsc = [...rawBattles].sort((a, b) => new Date(a.battle_time).getTime() - new Date(b.battle_time).getTime());

  // 逆推每场杯赛（非排位）开打前该英雄的奖杯数：
  // 已知最新快照/当前档案的英雄奖杯 `curT`，按时间倒序回推：
  // 打完某局后奖杯为 `afterT`，则该局加减杯 `delta` 前的奖杯为 `beforeT = afterT - delta`
  const runningAfterTrophies = new Map();
  const preMatchTrophyByIdx = new Map();
  const getBKey = (row) => {
    if (typeof row.brawler_id === 'number' && row.brawler_id > 0) return `ID:${row.brawler_id}`;
    if (row.brawler_name) return `NM:${String(row.brawler_name).toUpperCase()}`;
    return '';
  };

  for (let i = sortedAsc.length - 1; i >= 0; i--) {
    const row = sortedAsc[i];
    if (row.is_ranked) continue;
    const rt = String(row.battle_type || '').toLowerCase();
    if (rt === 'friendly' || rt === 'challenge' || rt === 'championshipchallenge' || rt === 'tournament') continue;
    const key = getBKey(row);
    if (!key) continue;

    const meInTeam = Array.isArray(row.teammates) ? row.teammates.find((t) => t && t.is_me) : null;
    const recordedPreTrophy = (typeof meInTeam?.trophies === 'number' && meInTeam.trophies >= 0) ? meInTeam.trophies : null;
    const delta = typeof row.trophy_change === 'number' ? row.trophy_change : null;
    if (recordedPreTrophy === null && delta === null) continue;

    const lb = (typeof row.brawler_id === 'number' && brawlerMapById.get(row.brawler_id))
      || (row.brawler_name && brawlerMapByName.get(String(row.brawler_name).toUpperCase()))
      || null;

    if (recordedPreTrophy !== null) {
      const afterT = typeof delta === 'number' ? (recordedPreTrophy + delta) : recordedPreTrophy;
      preMatchTrophyByIdx.set(i, {
        before: recordedPreTrophy,
        after: afterT,
        current: typeof lb?.trophies === 'number' ? lb.trophies : afterT,
        highest: typeof lb?.highestTrophies === 'number' ? lb.highestTrophies : null,
        delta,
      });
      runningAfterTrophies.set(key, recordedPreTrophy);
      continue;
    }

    let afterT = runningAfterTrophies.get(key);
    if (typeof afterT !== 'number' && lb && typeof lb.trophies === 'number') {
      afterT = lb.trophies;
    }

    if (typeof afterT === 'number') {
      const beforeT = typeof delta === 'number' ? (afterT - delta) : afterT;
      preMatchTrophyByIdx.set(i, {
        before: beforeT,
        after: afterT,
        current: typeof lb?.trophies === 'number' ? lb.trophies : afterT,
        highest: typeof lb?.highestTrophies === 'number' ? lb.highestTrophies : null,
        delta,
      });
      runningAfterTrophies.set(key, beforeT);
    }
  }

  const seriesList = [];
  let currentRanked = null;
  let currentFriendly = null;

  const normBrawlerKey = (name, id) => {
    const n = String(name || '').trim().toUpperCase();
    if (n) return n;
    if (typeof id === 'number' && id > 0) return `ID:${id}`;
    return '';
  };

  // 计算单小局的 6 人阵容指纹（BP/选人锁定后，同一场 BO3 的所有小局 6 个英雄完全一致）
  const getDraftSignature = (b, cleanMates) => {
    const myB = normBrawlerKey(b.brawler_name, b.brawler_id);
    const allyList = [
      myB,
      ...(Array.isArray(cleanMates) ? cleanMates.map((m) => normBrawlerKey(m?.brawler, m?.brawler_id)) : []),
    ].filter(Boolean).sort();
    const enemyList = (Array.isArray(b.opponents) ? b.opponents : [])
      .map((o) => normBrawlerKey(o?.brawler, o?.brawler_id))
      .filter(Boolean)
      .sort();
    // 若缺少对手列表（极早期老数据），至少按己方阵容 + 己方英雄比对
    return `${myB}|A:${allyList.join(',')}|E:${enemyList.join(',')}`;
  };

  const classifyNonRanked = (b) => {
    const bTypeRaw = String(b.battle_type || '').toLowerCase();
    const meInTeam = Array.isArray(b.teammates) ? b.teammates.find((t) => t && t.is_me) : null;
    const sampleBrawlerTrophy = typeof meInTeam?.trophies === 'number' ? meInTeam.trophies : null;
    const hasTrophyChange = typeof b.trophy_change === 'number';
    if (bTypeRaw === 'friendly' || (!hasTrophyChange && sampleBrawlerTrophy === -1)) {
      return 'friendly';
    }
    if (bTypeRaw === 'challenge' || bTypeRaw === 'championshipchallenge' || bTypeRaw === 'tournament') {
      return 'challenge';
    }
    if (!hasTrophyChange && sampleBrawlerTrophy === null && bTypeRaw && bTypeRaw !== 'ranked') {
      return 'friendly';
    }
    return 'ladder';
  };

  for (let i = 0; i < sortedAsc.length; i++) {
    const b = sortedAsc[i];
    const ts = new Date(b.battle_time).getTime();
    const { cleanMates } = splitRoundTeamEntries(b);
    const draftSig = getDraftSignature(b, cleanMates);

    if (!b.is_ranked) {
      currentRanked = null;
      const matchCategory = classifyNonRanked(b);

      // 友谊赛支持三局两胜（BO3 训练赛）自动合并：
      // 必须同时满足：同地图 + 同 6 人英雄阵容指纹（BP 锁定）+ 间隔 <= 22 分钟 + 尚未分出 2 胜/2 负
      if (matchCategory === 'friendly') {
        const gapMinutes = currentFriendly ? (ts - currentFriendly._lastTs) / 60000 : Infinity;
        const seriesFinished = currentFriendly && (
          currentFriendly.wins >= 2 ||
          currentFriendly.losses >= 2 ||
          (currentFriendly.draws === 0 && currentFriendly.rounds.length >= 3) ||
          currentFriendly.rounds.length >= 5
        );
        const sameFriendlySeries = Boolean(
          currentFriendly &&
          !seriesFinished &&
          gapMinutes <= 22 &&
          currentFriendly.map === b.map &&
          currentFriendly._draftSig === draftSig
        );

        if (!sameFriendlySeries) {
          currentFriendly = {
            series_id: `friendly_${ts}_${i}`,
            is_ranked: false,
            is_bo3: false,
            battle_type: b.battle_type || 'friendly',
            match_category: 'friendly',
            battle_time: b.battle_time,
            end_time: b.battle_time,
            battle_date_cst: b.battle_date_cst,
            battle_hour_cst: b.battle_hour_cst,
            season_key: getRankedSeasonByDate(new Date(b.battle_time)).key,
            mode: b.mode,
            map: b.map,
            outcome: b.result || 'draw',
            wins: 0,
            losses: 0,
            draws: 0,
            score_text: '',
            elo_change: null,
            trophy_change: null,
            brawler_trophies: null,
            duration: 0,
            is_star_player: false,
            brawler_id: b.brawler_id,
            brawler_name: b.brawler_name,
            teammates: cleanMates,
            opponents: b.opponents || [],
            rounds: [],
            _lastTs: ts,
            _draftSig: draftSig,
          };
          seriesList.push(currentFriendly);
        }

        currentFriendly.rounds.push(b);
        currentFriendly.end_time = b.battle_time;
        currentFriendly._lastTs = ts;
        currentFriendly.duration += b.duration || 120;
        if (b.is_star_player) currentFriendly.is_star_player = true;
        if (b.brawler_id) currentFriendly.brawler_id = b.brawler_id;
        if (b.brawler_name) currentFriendly.brawler_name = b.brawler_name;
        if (cleanMates.length) currentFriendly.teammates = cleanMates;
        if (Array.isArray(b.opponents) && b.opponents.length) currentFriendly.opponents = b.opponents;
        currentFriendly.battle_date_cst = b.battle_date_cst;
        currentFriendly.battle_hour_cst = b.battle_hour_cst;

        if (b.result === 'victory') currentFriendly.wins++;
        else if (b.result === 'defeat') currentFriendly.losses++;
        else currentFriendly.draws++;

        if (currentFriendly.rounds.length >= 2) {
          // 合并超过 1 小局即为 BO3 训练赛，显示总比分与「训练赛」标签
          currentFriendly.is_bo3 = true;
          currentFriendly.match_category = 'scrim';
          currentFriendly.score_text = `${currentFriendly.wins} : ${currentFriendly.losses}`;
          if (currentFriendly.wins >= 2) currentFriendly.outcome = 'victory';
          else if (currentFriendly.losses >= 2) currentFriendly.outcome = 'defeat';
          else if (currentFriendly.wins > currentFriendly.losses) currentFriendly.outcome = 'victory';
          else if (currentFriendly.losses > currentFriendly.wins) currentFriendly.outcome = 'defeat';
          else currentFriendly.outcome = 'draw';
        } else {
          currentFriendly.is_bo3 = false;
          currentFriendly.match_category = 'friendly';
          currentFriendly.score_text = '';
          currentFriendly.outcome = b.result || 'draw';
        }
        continue;
      }

      // 普通杯赛 / 挑战赛（单局不合并，不显示 1:0 比分）
      currentFriendly = null;
      const sid = `${matchCategory}_${ts}_${i}`;
      seriesList.push({
        series_id: sid,
        is_ranked: false,
        is_bo3: false,
        battle_type: b.battle_type || '',
        match_category: matchCategory,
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
        score_text: '',
        elo_change: null,
        trophy_change: b.trophy_change,
        brawler_trophies: matchCategory === 'ladder' ? (preMatchTrophyByIdx.get(i) || null) : null,
        duration: b.duration || 120,
        is_star_player: Boolean(b.is_star_player),
        brawler_id: b.brawler_id,
        brawler_name: b.brawler_name,
        teammates: cleanMates,
        opponents: b.opponents || [],
        rounds: [b],
      });
      continue;
    }

    currentFriendly = null;
    const gapMinutes = currentRanked ? (ts - currentRanked._lastTs) / 60000 : Infinity;
    const seriesFinished = currentRanked && (
      currentRanked.wins >= 2 ||
      currentRanked.losses >= 2 ||
      (currentRanked.draws === 0 && currentRanked.rounds.length >= 3) ||
      currentRanked.rounds.length >= 5
    );
    const sameSeries = Boolean(
      currentRanked &&
      !seriesFinished &&
      gapMinutes <= 22 &&
      currentRanked.map === b.map &&
      currentRanked._draftSig === draftSig
    );

    if (!sameSeries) {
      currentRanked = {
        series_id: b.series_id || `bo3_${ts}_${i}`,
        is_ranked: true,
        is_bo3: true,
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
        teammates: cleanMates,
        opponents: b.opponents || [],
        rounds: [],
        _lastTs: ts,
        _draftSig: draftSig,
      };
      seriesList.push(currentRanked);
    }

    currentRanked.rounds.push(b);
    currentRanked.end_time = b.battle_time;
    currentRanked._lastTs = ts;
    currentRanked.duration += b.duration || 125;
    if (b.is_star_player) currentRanked.is_star_player = true;
    if (b.brawler_id) currentRanked.brawler_id = b.brawler_id;
    if (b.brawler_name) currentRanked.brawler_name = b.brawler_name;
    if (cleanMates.length) currentRanked.teammates = cleanMates;
    if (Array.isArray(b.opponents) && b.opponents.length) currentRanked.opponents = b.opponents;
    if (typeof b.series_elo_change === 'number') currentRanked.elo_change = b.series_elo_change;

    if (b.result === 'victory') currentRanked.wins++;
    else if (b.result === 'defeat') currentRanked.losses++;
    else currentRanked.draws++;

    currentRanked.battle_date_cst = b.battle_date_cst;
    currentRanked.battle_hour_cst = b.battle_hour_cst;

    currentRanked.score_text = `${currentRanked.wins} : ${currentRanked.losses}`;
    if (currentRanked.wins >= 2) {
      currentRanked.outcome = 'victory';
    } else if (currentRanked.losses >= 2) {
      currentRanked.outcome = 'defeat';
    } else if (currentRanked.rounds.length >= 3 && currentRanked.draws === 0) {
      if (currentRanked.wins > currentRanked.losses) currentRanked.outcome = 'victory';
      else if (currentRanked.losses > currentRanked.wins) currentRanked.outcome = 'defeat';
      else currentRanked.outcome = 'draw';
    } else {
      currentRanked.outcome = currentRanked.wins > currentRanked.losses ? 'victory' : (currentRanked.losses > currentRanked.wins ? 'defeat' : 'in_progress');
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

// 为每场对局附加全局汇总 + 分小局明细战斗数据（KDA / 伤害 / 承伤 / 治疗 / 占比）
  for (const s of seriesList) {
    const { battle_stats, my_overall_stats } = buildSeriesBattleStats(s);
    s.battle_stats = battle_stats;
    s.my_overall_stats = my_overall_stats;
  }

  return seriesList;
}

// ---------- 核心同步逻辑 ----------

async function syncPlayerToDb(tag) {
  const { player, battlelog } = await fetchBrawlApi(tag);
  saveLiveProfileCache(tag, player).catch(() => null);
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
  const groupedSeries = groupBattlesIntoSeries(normalizedSmall, rankedElo, lastKnownElo, player.brawlers);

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

  let backfilledStatsCount = 0;
  if (battleRows.length > 0) {
    await sbRequest('battles?on_conflict=player_tag,battle_time', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: battleRows,
    });

    // 为官方最近 25 小局窗口内已存在但旧版未保存 stats 的对局，自动补写 teammates/opponents（不改动已填分差）
    const rowsWithStats = battleRows.filter((r) => rowHasAnyBattleStats(r));
    if (rowsWithStats.length > 0) {
      try {
        const minBt = rowsWithStats.reduce(
          (min, r) => (!min || r.battle_time < min ? r.battle_time : min),
          ''
        );
        const existingRecent = await sbRequest(
          `battles?select=battle_time,teammates,opponents&player_tag=eq.${encodeURIComponent(tag)}&battle_time=gte.${encodeURIComponent(minBt)}&limit=60`
        );
        const existingByTime = new Map();
        for (const ex of existingRecent || []) {
          existingByTime.set(new Date(ex.battle_time).getTime(), ex);
        }
        const needPatch = rowsWithStats.filter((r) => {
          const ex = existingByTime.get(new Date(r.battle_time).getTime());
          return ex && !rowHasAnyBattleStats(ex);
        });
        if (needPatch.length > 0) {
          await Promise.all(
            needPatch.map((r) =>
              sbRequest(
                `battles?player_tag=eq.${encodeURIComponent(tag)}&battle_time=eq.${encodeURIComponent(r.battle_time)}`,
                {
                  method: 'PATCH',
                  headers: { Prefer: 'return=minimal' },
                  body: { teammates: r.teammates, opponents: r.opponents },
                }
              ).catch(() => null)
            )
          );
          backfilledStatsCount = needPatch.length;
        }
      } catch (_) {}
    }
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

  const tpPatchRes = await fetch(`${getSbBase()}/tracked_players?player_tag=eq.${encodeURIComponent(tag)}`, {
    method: 'PATCH',
    headers: getSbHeaders({ Prefer: 'return=representation' }),
    body: JSON.stringify({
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
    }),
  });
  const patchedRows = tpPatchRes.ok ? await tpPatchRes.json().catch(() => []) : [];
  if (!Array.isArray(patchedRows) || patchedRows.length === 0) {
    await sbRequest('tracked_players?on_conflict=player_tag', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: {
        player_tag: tag,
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
        baseline_year: Number(getTodayCst().slice(0, 4)),
      },
    }).catch(() => null);
  }

  // 自动检测已结算赛季是否需要归档或锁定最终结算分（含进入休赛期的当前赛季 + 上一官方赛季）
  const syncCustomEnd = await resolveEffectiveSeasonEndIso(tag);
  const curSeason = getRankedSeasonByDate(now, syncCustomEnd);
  const prevSeasonKey = `S${curSeason.seasonNum - 1}`;
  const seasonsToFinalize = [];
  if (curSeason.isRestPeriod) {
    seasonsToFinalize.push({ season: curSeason, forceRecalc: false });
  }

  try {
    const prevSeasonInfo = getRankedSeasonByKey(prevSeasonKey, syncCustomEnd);
    const prevEx = await sbRequest(
      `season_reports?player_tag=eq.${encodeURIComponent(tag)}&season_key=eq.${encodeURIComponent(prevSeasonKey)}&limit=1`
    );
    const prevRow = Array.isArray(prevEx) && prevEx[0] ? prevEx[0] : null;
    const prevDaily = Array.isArray(prevRow?.daily_summary) ? prevRow.daily_summary : [];
    const prevMeta = prevDaily.find((x) => x && x._meta === 'combat_stats') || null;
    const prevCutoffMs = prevMeta?.cutoffEndIso ? new Date(prevMeta.cutoffEndIso).getTime() : NaN;
    const curStartMs = new Date(curSeason.startIso).getTime();
    const invalidPrevCutoff = Boolean(
      !prevMeta?.cutoffEndIso ||
      isNaN(prevCutoffMs) ||
      prevCutoffMs > curStartMs ||
      (prevSeasonInfo.customEndIso && prevMeta.cutoffEndIso !== prevSeasonInfo.endIso)
    );
    const prevMissingFinal = !prevRow || prevRow.end_elo === null || !prevMeta?.locked;
    if (prevMissingFinal || invalidPrevCutoff) {
      seasonsToFinalize.push({ season: prevSeasonInfo, forceRecalc: true });
    }
  } catch (_) {}

  for (const item of seasonsToFinalize) {
    const targetSeason = item.season;
    const forceRecalc = Boolean(item.forceRecalc);
    try {
      const existing = await sbRequest(
        `season_reports?player_tag=eq.${encodeURIComponent(tag)}&season_key=eq.${encodeURIComponent(targetSeason.key)}&limit=1`
      );
      const exRow = Array.isArray(existing) && existing[0] ? existing[0] : null;
      const rawExDaily = Array.isArray(exRow?.daily_summary) ? exRow.daily_summary : [];
      const exMeta = rawExDaily.find((x) => x && x._meta === 'combat_stats') || null;
      const isTargetSettled = Date.now() >= new Date(targetSeason.endIso).getTime();

      if (!forceRecalc && exRow && isTargetSettled && exMeta?.locked && exRow.end_elo !== null) {
        continue;
      }

      const latestBattles = await sbRequest(
        `battles?select=battle_date_cst&player_tag=eq.${encodeURIComponent(tag)}&battle_time=gte.${encodeURIComponent(targetSeason.startIso)}&battle_time=lt.${encodeURIComponent(targetSeason.endIso)}&is_ranked=eq.true&order=battle_time.desc&limit=1`
      );
      const latestSnaps = await sbRequest(
        `snapshots?select=ranked_elo&player_tag=eq.${encodeURIComponent(tag)}&captured_at=gte.${encodeURIComponent(targetSeason.startIso)}&captured_at=lt.${encodeURIComponent(targetSeason.endIso)}&ranked_elo=not.is.null&order=captured_at.desc&limit=1`
      );
      const hasData = (latestBattles && latestBattles.length > 0) || (latestSnaps && latestSnaps.length > 0);
      if (!hasData) continue;

      await buildAndSaveSeasonReport(
        tag,
        targetSeason.key,
        forceRecalc ? targetSeason.title : (exRow?.season_title || targetSeason.title),
        exRow?.notes ?? null,
        syncCustomEnd,
        targetSeason.endIso,
        forceRecalc
      );
    } catch (_) {}
  }

  return {
    tag,
    name: player.name,
    trophies: player.trophies,
    rankedElo,
    rankedName,
    syncedBattles: battleRows.length,
    syncedSeries: groupedSeries.length,
    backfilledStatsCount,
    syncedAt: now.toISOString(),
  };
}

// ---------- 聚合统计（修复：神图与克星图严格互斥，绝不把 100% 胜率地图放进克星图！） ----------

function aggregateBySeries(seriesList) {
  const brawlerMap = {};
  const mateMap = {};
  const mapMap = {};
  const dailyMap = {};
  let totalDecidedWins = 0;
  let totalDecidedLosses = 0;
  let totalMvp = 0;
  let statsSeriesCount = 0;
  let totalKills = 0;
  let totalDeaths = 0;
  let totalDmg = 0;
  let totalStatsDur = 0;

  for (const s of seriesList) {
    const isWin = s.outcome === 'victory';
    const isLoss = s.outcome === 'defeat';
    if (isWin) totalDecidedWins++;
    else if (isLoss) totalDecidedLosses++;
    if (s.is_star_player) totalMvp++;

    const mySt = s.my_overall_stats;
    const hasMySt = Boolean(mySt && (typeof mySt.kills === 'number' || typeof mySt.damageDealt === 'number'));
    if (hasMySt) {
      statsSeriesCount++;
      totalKills += mySt.kills || 0;
      totalDeaths += mySt.deaths || 0;
      totalDmg += mySt.damageDealt || 0;
      totalStatsDur += s.duration || 0;
    }

    if (s.brawler_name) {
      if (!brawlerMap[s.brawler_name]) {
        brawlerMap[s.brawler_name] = {
          name: s.brawler_name, id: s.brawler_id, seriesCount: 0, wins: 0, losses: 0, mvp: 0,
          _kills: 0, _deaths: 0, _damage: 0, _statsDur: 0, _statsCnt: 0, _maps: {},
        };
      }
      if (!brawlerMap[s.brawler_name].id && s.brawler_id) brawlerMap[s.brawler_name].id = s.brawler_id;
      brawlerMap[s.brawler_name].seriesCount++;
      if (isWin) brawlerMap[s.brawler_name].wins++;
      if (isLoss) brawlerMap[s.brawler_name].losses++;
      if (s.is_star_player) brawlerMap[s.brawler_name].mvp++;
      if (hasMySt) {
        brawlerMap[s.brawler_name]._statsCnt++;
        brawlerMap[s.brawler_name]._kills += mySt.kills || 0;
        brawlerMap[s.brawler_name]._deaths += mySt.deaths || 0;
        brawlerMap[s.brawler_name]._damage += mySt.damageDealt || 0;
        brawlerMap[s.brawler_name]._statsDur += s.duration || 0;
      }
      if (s.map) {
        const mKey = `${s.mode || 'unknown'}|${s.map}`;
        if (!brawlerMap[s.brawler_name]._maps[mKey]) {
          brawlerMap[s.brawler_name]._maps[mKey] = { map: s.map, mode: s.mode || 'unknown', seriesCount: 0, wins: 0, losses: 0 };
        }
        brawlerMap[s.brawler_name]._maps[mKey].seriesCount++;
        if (isWin) brawlerMap[s.brawler_name]._maps[mKey].wins++;
        if (isLoss) brawlerMap[s.brawler_name]._maps[mKey].losses++;
      }
    }

    if (Array.isArray(s.teammates)) {
      for (const m of s.teammates) {
        if (!m || !m.tag || m.is_me) continue;
        if (!mateMap[m.tag]) mateMap[m.tag] = { tag: m.tag, name: m.name || m.tag, seriesCount: 0, wins: 0, losses: 0 };
        mateMap[m.tag].name = m.name || mateMap[m.tag].name;
        mateMap[m.tag].seriesCount++;
        if (isWin) mateMap[m.tag].wins++;
        if (isLoss) mateMap[m.tag].losses++;
      }
    }

    if (s.map) {
      const key = `${s.mode || 'unknown'}|${s.map}`;
      if (!mapMap[key]) mapMap[key] = { key, mode: s.mode || 'unknown', map: s.map, seriesCount: 0, wins: 0, losses: 0, _brawlers: {}, _opponents: {} };
      mapMap[key].seriesCount++;
      if (isWin) mapMap[key].wins++;
      if (isLoss) mapMap[key].losses++;
      if (s.brawler_name) {
        if (!mapMap[key]._brawlers[s.brawler_name]) {
          mapMap[key]._brawlers[s.brawler_name] = { name: s.brawler_name, id: s.brawler_id, seriesCount: 0, wins: 0, losses: 0 };
        }
        if (!mapMap[key]._brawlers[s.brawler_name].id && s.brawler_id) mapMap[key]._brawlers[s.brawler_name].id = s.brawler_id;
        mapMap[key]._brawlers[s.brawler_name].seriesCount++;
        if (isWin) mapMap[key]._brawlers[s.brawler_name].wins++;
        if (isLoss) mapMap[key]._brawlers[s.brawler_name].losses++;
      }
      // 统计本图遭遇的敌方英雄（按整场 BO3 去重，用于贝叶斯平滑计算 Top 3 克星）
      if (Array.isArray(s.opponents) && s.opponents.length) {
        const seenOppInSeries = new Set();
        for (const opp of s.opponents) {
          const oppName = String(opp?.brawler || '').trim();
          if (!oppName) continue;
          const normOpp = oppName.toUpperCase();
          if (seenOppInSeries.has(normOpp)) continue;
          seenOppInSeries.add(normOpp);
          if (!mapMap[key]._opponents[normOpp]) {
            mapMap[key]._opponents[normOpp] = { name: oppName, id: opp.brawler_id || null, seriesCount: 0, wins: 0, losses: 0 };
          }
          if (!mapMap[key]._opponents[normOpp].id && opp.brawler_id) mapMap[key]._opponents[normOpp].id = opp.brawler_id;
          mapMap[key]._opponents[normOpp].seriesCount++;
          if (isWin) mapMap[key]._opponents[normOpp].wins++;
          if (isLoss) mapMap[key]._opponents[normOpp].losses++;
        }
      }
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

  const calcRate = (w, l) => (w + l > 0 ? Number(((w / (w + l)) * 100).toFixed(1)) : 0);
  const withRate = (arr) =>
    arr.map((x) => ({
      ...x,
      winRate: calcRate(x.wins, x.losses),
    }));

  const allBrawlers = Object.values(brawlerMap).map((b) => {
    const mapsList = Object.values(b._maps || {})
      .map((m) => ({ ...m, winRate: calcRate(m.wins, m.losses) }))
      .sort((a, c) => c.seriesCount - a.seriesCount || c.winRate - a.winRate);
    const { _maps, _kills, _deaths, _damage, _statsDur, _statsCnt, ...cleanB } = b;
    return {
      ...cleanB,
      winRate: calcRate(b.wins, b.losses),
      mvpRate: b.seriesCount > 0 ? Number(((b.mvp / b.seriesCount) * 100).toFixed(1)) : 0,
      kd: _statsCnt > 0 ? (_deaths > 0 ? Number((_kills / _deaths).toFixed(2)) : _kills) : null,
      avgDps: _statsDur > 0 ? Math.round(_damage / _statsDur) : null,
      maps: mapsList,
    };
  }).sort((a, b) => b.seriesCount - a.seriesCount || b.winRate - a.winRate);

  const topBrawlers = allBrawlers;
  const topTeammates = withRate(Object.values(mateMap)).sort((a, b) => b.seriesCount - a.seriesCount || b.winRate - a.winRate);

  const priorWinRate =
    totalDecidedWins + totalDecidedLosses > 0
      ? totalDecidedWins / (totalDecidedWins + totalDecidedLosses)
      : 0.5;
  const BAYES_M = 3;

  const allMaps = Object.values(mapMap).map((m) => {
    const brawlersList = Object.values(m._brawlers || {})
      .map((b) => ({ ...b, winRate: calcRate(b.wins, b.losses) }))
      .sort((a, c) => c.seriesCount - a.seriesCount || c.winRate - a.winRate);
    // 方案 B：贝叶斯平滑计算单图 Top 3 克制英雄（同图遭遇 >= 2 局且我方胜率 < 50%）
    const topCounters = Object.values(m._opponents || {})
      .filter((o) => (o.wins + o.losses) >= 2 && o.wins < o.losses)
      .map((o) => {
        const decided = o.wins + o.losses;
        const bayesScore = Number((((o.wins + BAYES_M * priorWinRate) / (decided + BAYES_M)) * 100).toFixed(2));
        return {
          ...o,
          winRate: calcRate(o.wins, o.losses),
          bayesScore,
        };
      })
      .sort((a, c) => a.bayesScore - c.bayesScore || c.losses - a.losses || a.winRate - c.winRate || c.seriesCount - a.seriesCount)
      .slice(0, 3);
    const { _brawlers, _opponents, ...cleanM } = m;
    return {
      ...cleanM,
      winRate: calcRate(m.wins, m.losses),
      topBrawlers: brawlersList,
      topCounters,
    };
  });

  // 胜率神图：必须至少 1 胜且胜率 > 50%，优先样本 >= 2 的地图（保留前 8 张供归档端按 >70% 精筛）
  const winMaps = allMaps
    .filter((m) => m.wins > 0 && m.winRate > 50)
    .sort((a, b) => (b.seriesCount >= 2 ? 1 : 0) - (a.seriesCount >= 2 ? 1 : 0) || b.winRate - a.winRate || b.wins - a.wins);
  const bestMaps = winMaps.slice(0, 8);
  const bestKeys = new Set(bestMaps.map((m) => m.key));

  // 克星图：严格排除已进神图的地图，且必须至少输过 1 局，优先样本 >= 2 的地图（保留前 8 张供归档端按 <30% 精筛）
  const lossMaps = allMaps
    .filter((m) => m.losses > 0 && !bestKeys.has(m.key))
    .sort((a, b) => (b.seriesCount >= 2 ? 1 : 0) - (a.seriesCount >= 2 ? 1 : 0) || (a.winRate < 50 ? 0 : 1) - (b.winRate < 50 ? 0 : 1) || a.winRate - b.winRate || b.losses - a.losses);
  const worstMaps = lossMaps.slice(0, 8);

  const dailySummary = withRate(Object.values(dailyMap)).sort((a, b) => b.date.localeCompare(a.date));
  const combatStats = {
    mvpRate: seriesList.length > 0 ? Number(((totalMvp / seriesList.length) * 100).toFixed(1)) : 0,
    kd: statsSeriesCount > 0 ? (totalDeaths > 0 ? Number((totalKills / totalDeaths).toFixed(2)) : totalKills) : null,
    avgKills: statsSeriesCount > 0 ? Number((totalKills / statsSeriesCount).toFixed(1)) : null,
    avgDeaths: statsSeriesCount > 0 ? Number((totalDeaths / statsSeriesCount).toFixed(1)) : null,
    avgDps: totalStatsDur > 0 ? Math.round(totalDmg / totalStatsDur) : null,
  };

  return { topBrawlers, allBrawlers, topTeammates, bestMaps, worstMaps, allMaps, dailySummary, combatStats };
}

// 统一将旧月度 season_reports（如 2026-12）转换为官方赛季（S51），并标注是否已结算
function normalizeSeasonReports(rawReports, currentSeason = null, customEndIso = null) {
  const byOfficialKey = {};
  for (const r of rawReports || []) {
    const isOfficial = /^S\d+$/i.test(r.season_key || '');
    const rawDaily = Array.isArray(r.daily_summary) ? r.daily_summary : [];
    const metaEntry = rawDaily.find((x) => x && x._meta === 'combat_stats') || null;
    const curStartMs = currentSeason?.startIso ? new Date(currentSeason.startIso).getTime() : Infinity;
    const metaCutoffMs = metaEntry?.cutoffEndIso ? new Date(metaEntry.cutoffEndIso).getTime() : NaN;
    const validMetaCutoff = Boolean(
      metaEntry?.locked &&
      typeof r.end_elo === 'number' &&
      !isNaN(metaCutoffMs) &&
      (currentSeason && r.season_key === currentSeason.key ? true : metaCutoffMs <= curStartMs)
    );
    const sInfo = getRankedSeasonByKey(r.season_key, customEndIso, validMetaCutoff ? metaEntry.cutoffEndIso : null);
    const officialKey = sInfo.key;
    const isCurrent = Boolean(currentSeason && officialKey === currentSeason.key);
    const isSettled = isCurrent
      ? Boolean(currentSeason.isRestPeriod)
      : (currentSeason
          ? sInfo.seasonNum < currentSeason.seasonNum
          : Date.now() >= new Date(sInfo.endIso).getTime());

    const startDate = isCurrent
      ? currentSeason.startDateCst
      : (r.start_date && isOfficial ? r.start_date : sInfo.startDateCst);
    const endDate = isCurrent
      ? currentSeason.endDateCst
      : sInfo.endDateCst;

    const settledEndElo = isSettled && typeof r.end_elo === 'number' ? r.end_elo : null;
    const settledNetElo = isSettled && typeof r.net_elo === 'number' ? r.net_elo : null;
    const cleanDaily = rawDaily.filter((x) => x && !x._meta);
    const combatStats = metaEntry
      ? {
          mvpCount: typeof metaEntry.mvpCount === 'number' ? metaEntry.mvpCount : 0,
          mvpRate: typeof metaEntry.mvpRate === 'number' ? metaEntry.mvpRate : 0,
          kd: typeof metaEntry.kd === 'number' ? metaEntry.kd : null,
          avgKills: typeof metaEntry.avgKills === 'number' ? metaEntry.avgKills : null,
          avgDeaths: typeof metaEntry.avgDeaths === 'number' ? metaEntry.avgDeaths : null,
          avgDps: typeof metaEntry.avgDps === 'number' ? metaEntry.avgDps : null,
        }
      : null;

    const normalized = {
      ...r,
      raw_season_key: r.season_key,
      season_key: officialKey,
      season_title: isOfficial ? (r.season_title || (isCurrent ? currentSeason.title : sInfo.title)) : sInfo.title,
      start_date: startDate,
      end_date: endDate,
      is_legacy_key: !isOfficial,
      is_current_season: isCurrent,
      is_settled: isSettled,
      end_elo: settledEndElo,
      final_elo: settledEndElo,
      net_elo: settledNetElo,
      top_brawlers: Array.isArray(r.top_brawlers) ? r.top_brawlers : [],
      top_teammates: Array.isArray(r.top_teammates) ? r.top_teammates : [],
      best_maps: Array.isArray(r.best_maps) ? r.best_maps : [],
      worst_maps: Array.isArray(r.worst_maps) ? r.worst_maps : [],
      daily_summary: cleanDaily,
      combat_stats: combatStats,
      is_locked: Boolean(metaEntry?.locked || (isSettled && settledEndElo !== null)),
      cutoff_end_iso: metaEntry?.cutoffEndIso || null,
    };
    // 如果官方 key 已存在，优先保留官方 Sxx 记录
    if (!byOfficialKey[officialKey] || isOfficial) {
      byOfficialKey[officialKey] = normalized;
    }
  }
  return Object.values(byOfficialKey).sort((a, b) => {
    const na = Number(String(a.season_key).replace(/\D/g, '')) || 0;
    const nb = Number(String(b.season_key).replace(/\D/g, '')) || 0;
    return nb - na;
  });
}

async function buildAndSaveSeasonReport(tag, seasonKey, customTitle, notes, customEndIso = null, explicitEndIso = null, force = false) {
  let effCustomEnd = customEndIso;
  if (effCustomEnd === null) {
    effCustomEnd = await resolveEffectiveSeasonEndIso(tag);
  }
  const targetKey = getRankedSeasonByKey(seasonKey).key;
  let exRow = null;
  try {
    const exArr = await sbRequest(
      `season_reports?player_tag=eq.${encodeURIComponent(tag)}&season_key=eq.${encodeURIComponent(targetKey)}&limit=1`
    );
    exRow = Array.isArray(exArr) && exArr[0] ? exArr[0] : null;
  } catch (_) {}
  const exDaily = Array.isArray(exRow?.daily_summary) ? exRow.daily_summary : [];
  const exMeta = exDaily.find((x) => x && x._meta === 'combat_stats') || null;
  if (!force && exRow && exRow.end_elo !== null && exMeta?.locked) {
    return exRow;
  }

  const curSeasonNow = getRankedSeasonByDate(new Date(), effCustomEnd);
  const canReuseLockedCutoff = Boolean(!force && exRow && exRow.end_elo !== null && exMeta?.locked && exMeta?.cutoffEndIso);
  const resolvedEndIso = explicitEndIso || (canReuseLockedCutoff ? exMeta.cutoffEndIso : null) || null;
  const parsedKeyInfo = getRankedSeasonByKey(seasonKey, effCustomEnd, resolvedEndIso);
  const sInfo = (parsedKeyInfo.key === curSeasonNow.key && !explicitEndIso) ? curSeasonNow : parsedKeyInfo;
  const isSettled = Date.now() >= new Date(sInfo.endIso).getTime();

  const battles = await sbSelectAll(
    'battles',
    `player_tag=eq.${encodeURIComponent(tag)}&battle_time=gte.${encodeURIComponent(sInfo.startIso)}&battle_time=lt.${encodeURIComponent(sInfo.endIso)}&is_ranked=eq.true&order=battle_time.asc`
  );
  const seriesList = groupBattlesIntoSeries(battles, null, null);

  const snaps = await sbSelectAll(
    'snapshots',
    `player_tag=eq.${encodeURIComponent(tag)}&captured_at=gte.${encodeURIComponent(sInfo.startIso)}&captured_at=lt.${encodeURIComponent(sInfo.endIso)}&order=captured_at.asc`
  );
  const eloSnaps = snaps.filter((s) => typeof s.ranked_elo === 'number');

  let wins = 0, losses = 0, draws = 0, mvpCount = 0;
  for (const s of seriesList) {
    if (s.outcome === 'victory') wins++;
    else if (s.outcome === 'defeat') losses++;
    else draws++;
    if (s.is_star_player) mvpCount++;
  }
  const winRate = wins + losses > 0 ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0;
  const agg = aggregateBySeries(seriesList);

  const startElo = eloSnaps.length ? eloSnaps[0].ranked_elo : null;
  // 最终分数仅在赛季正式结算后锁定，进行中暂不写入最终结算分
  let endElo = isSettled && eloSnaps.length ? eloSnaps[eloSnaps.length - 1].ranked_elo : null;
  if (isSettled && endElo === null) {
    try {
      const fbSnap = await sbRequest(
        `snapshots?select=ranked_elo&player_tag=eq.${encodeURIComponent(tag)}&captured_at=lt.${encodeURIComponent(sInfo.endIso)}&ranked_elo=not.is.null&order=captured_at.desc&limit=1`
      );
      if (typeof fbSnap?.[0]?.ranked_elo === 'number') endElo = fbSnap[0].ranked_elo;
    } catch (_) {}
  }
  if (isSettled && endElo === null && battles.length > 0) {
    for (let bi = battles.length - 1; bi >= 0; bi--) {
      if (typeof battles[bi]?.raw_elo_after === 'number') {
        endElo = battles[bi].raw_elo_after;
        break;
      }
    }
  }
  let peakElo = null;
  let peakRankName = null;
  for (const sn of eloSnaps) {
    const candidatePeak = typeof sn.highest_season_elo === 'number' && sn.highest_season_elo > (sn.ranked_elo || 0)
      ? sn.highest_season_elo
      : sn.ranked_elo;
    if (peakElo === null || (candidatePeak !== null && candidatePeak > peakElo)) {
      peakElo = candidatePeak;
      peakRankName = sn.ranked_rank_name || peakRankName;
    }
  }
  if (typeof peakElo === 'number' && peakElo >= 6000 && (!peakRankName || String(peakRankName).toUpperCase().includes('MYTHIC'))) {
    peakRankName = peakElo >= 11250
      ? 'PRO'
      : (peakElo >= 10250 ? 'MASTERS III'
      : (peakElo >= 9250 ? 'MASTERS II'
      : (peakElo >= 8250 ? 'MASTERS I'
      : (peakElo >= 7500 ? 'LEGENDARY III'
      : (peakElo >= 6750 ? 'LEGENDARY II' : 'LEGENDARY I')))));
  }
  const netElo = isSettled && startElo !== null && endElo !== null ? endElo - startElo : null;

  // 若调用方未传 notes（null/undefined），保留已有归档中的复盘寄语
  let finalNotes = notes;
  if (finalNotes === null || finalNotes === undefined) {
    try {
      const ex = await sbRequest(`season_reports?select=notes&player_tag=eq.${encodeURIComponent(tag)}&season_key=eq.${encodeURIComponent(sInfo.key)}&limit=1`);
      finalNotes = ex?.[0]?.notes || '';
    } catch (_) {
      finalNotes = '';
    }
  }

  const reportRow = {
    player_tag: tag,
    season_key: sInfo.key,
    season_title: force ? (customTitle || sInfo.title) : (customTitle || exRow?.season_title || sInfo.title),
    start_date: sInfo.startDateCst,
    end_date: sInfo.endDateCst,
    total_matches: seriesList.length,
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
    daily_summary: [
      ...agg.dailySummary,
      {
        _meta: 'combat_stats',
        ...(agg.combatStats || {}),
        mvpCount,
        locked: Boolean(isSettled && endElo !== null),
        cutoffEndIso: sInfo.endIso,
      },
    ],
    notes: String(finalNotes || ''),
  };

  const saved = await sbRequest('season_reports?on_conflict=player_tag,season_key', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: reportRow,
  });

  return Array.isArray(saved) ? saved[0] : reportRow;
}

// ---------- 路由处理 ----------

async function handleAuth(req, res) {
  if (!isDbConfigured()) {
    return res.status(500).json({ error: '尚未配置 Supabase 数据库环境变量。' });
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
      return res.status(409).json({ error: `标签 ${tag} 已经绑定过了，请切换到「登录」模式输入口令。` });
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
    return res.status(200).json({ token: signSession(tag), tag, isNew: true, sync: syncRes });
  } else {
    if (!user) {
      return res.status(404).json({ error: `标签 ${tag} 尚未绑定追踪，请先点击「首次绑定」。` });
    }
    const checkHash = hashPin(pin, user.pin_salt);
    if (checkHash !== user.pin_hash) {
      return res.status(401).json({ error: '口令不正确，请重试。' });
    }
    return res.status(200).json({ token: signSession(tag), tag, playerName: user.player_name });
  }
}

async function handleDashboard(req, res) {
  if (!isDbConfigured()) {
    return res.status(500).json({ error: '尚未配置 Supabase 数据库环境变量。' });
  }
  const sessionTag = verifySession(req);
  if (!sessionTag) return res.status(401).json({ error: '登录已过期，请重新登录。' });
  const reqTarget = cleanPlayerTag(req.query.targetTag);
  const isViewingOther = Boolean(reqTarget && reqTarget !== sessionTag);
  const tag = isViewingOther ? reqTarget : sessionTag;

  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : getTodayCst();
  const scope = req.query.scope === 'all' ? 'all' : 'ranked';
  const prevDayDate = new Date(new Date(`${targetDate}T12:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);
  const nextDayDate = new Date(new Date(`${targetDate}T12:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10);
  const customEndIso = await resolveEffectiveSeasonEndIso(tag);
  const curSeason = getRankedSeasonByDate(new Date(), customEndIso);
  const prevSeasonInfo = getRankedSeasonByKey(`S${curSeason.seasonNum - 1}`, customEndIso);
  const curBattleFetchStartIso = new Date(
    Math.min(new Date(curSeason.startIso).getTime(), new Date(prevSeasonInfo.endIso).getTime()) - 48 * 3600 * 1000
  ).toISOString();

  const livePlayerPromise = fetchPlayerOnly(tag).catch(() => null);

  const [players, windowBattles, recentDaysRaw, daySnaps, prevSnapRaw, adjRaw, rawSeasonReports, currentSeasonBattlesRaw, currentSeasonSnaps, livePlayer, cachedLive] = await Promise.all([
    sbRequest(`tracked_players?player_tag=eq.${encodeURIComponent(tag)}&limit=1`),
    sbSelectAll(
      'battles',
      `player_tag=eq.${encodeURIComponent(tag)}&battle_date_cst=gte.${prevDayDate}&battle_date_cst=lte.${nextDayDate}&order=battle_time.asc`
    ),
    sbRequest(
      `battles?select=battle_date_cst,is_ranked,battle_type,trophy_change,result,series_id,series_outcome&player_tag=eq.${encodeURIComponent(tag)}&order=battle_date_cst.desc&limit=800`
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
    sbSelectAll(
      'battles',
      `player_tag=eq.${encodeURIComponent(tag)}&battle_time=gte.${encodeURIComponent(curBattleFetchStartIso)}&battle_time=lt.${encodeURIComponent(curSeason.endIso)}&is_ranked=eq.true&order=battle_time.asc`
    ),
    sbSelectAll(
      'snapshots',
      `player_tag=eq.${encodeURIComponent(tag)}&captured_at=gte.${encodeURIComponent(curBattleFetchStartIso)}&captured_at=lt.${encodeURIComponent(curSeason.endIso)}&order=captured_at.asc`
    ),
    livePlayerPromise,
    getLiveProfileCache(tag),
  ]);

  if (livePlayer) {
    saveLiveProfileCache(tag, livePlayer).catch(() => null);
  }
  const profile = players?.[0] || { player_tag: tag };
  const liveMeta = livePlayer ? extractRankedMeta(livePlayer) : (cachedLive?.rankedMeta || {});
  const latestSnap = (currentSeasonSnaps && currentSeasonSnaps.length)
    ? currentSeasonSnaps[currentSeasonSnaps.length - 1]
    : (daySnaps && daySnaps.length ? daySnaps[daySnaps.length - 1] : null);

  const curRankedElo = liveMeta.rankedElo ?? profile.last_ranked_elo ?? latestSnap?.ranked_elo ?? null;
  const curRankedRank = liveMeta.rankedRank ?? null;
  const curRankedName = liveMeta.rankedRankName || profile.last_ranked_name || latestSnap?.ranked_rank_name || null;

  const seasonPeakElo = liveMeta.highestSeasonRankedElo ?? latestSnap?.highest_season_elo ?? curRankedElo;
  const seasonPeakRank = liveMeta.highestSeasonRankedRank ?? curRankedRank;
  const seasonPeakName = liveMeta.highestSeasonRankedRankName || curRankedName;

  const allTimePeakElo = liveMeta.highestAllTimeRankedElo ?? latestSnap?.highest_alltime_elo ?? seasonPeakElo;
  const allTimePeakRank = liveMeta.highestAllTimeRankedRank ?? seasonPeakRank;
  const allTimePeakName = liveMeta.highestAllTimeRankedRankName || seasonPeakName;

  const effectiveLiveBrawlers = (livePlayer?.brawlers && livePlayer.brawlers.length) ? livePlayer.brawlers : (cachedLive?.brawlersMini || []);
  const allWindowSeries = groupBattlesIntoSeries(windowBattles, null, null, effectiveLiveBrawlers);
  const daySeries = allWindowSeries
    .filter((s) => {
      if (s.battle_date_cst !== targetDate) return false;
      if (scope === 'ranked') return Boolean(s.is_ranked || s.match_category === 'scrim');
      return true;
    })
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

  const prevSnap = prevSnapRaw?.[0] || null;
  const eloSnapsToday = (daySnaps || []).filter((sn) => typeof sn.ranked_elo === 'number');
  const startElo =
    prevSnap && typeof prevSnap.ranked_elo === 'number'
      ? prevSnap.ranked_elo
      : (eloSnapsToday.length ? eloSnapsToday[0].ranked_elo : null);
  const endElo = targetDate === getTodayCst() && typeof curRankedElo === 'number'
    ? curRankedElo
    : (eloSnapsToday.length ? eloSnapsToday[eloSnapsToday.length - 1].ranked_elo : startElo);
  const snapEloDelta = startElo !== null && endElo !== null ? endElo - startElo : null;
  const autoEloDelta = hasAnySeriesElo ? seriesEloSum : snapEloDelta;

  const adjustment = adjRaw?.[0] || null;
  const finalEloDelta =
    adjustment && typeof adjustment.elo_override === 'number'
      ? adjustment.elo_override
      : autoEloDelta;

  const dateSummaryMap = {};
  const seenSeriesByDate = {};
  for (const row of recentDaysRaw || []) {
    const isFriendlyRow = String(row.battle_type || '').toLowerCase() === 'friendly' || (!row.is_ranked && row.trophy_change === null);
    if (scope === 'ranked' && !row.is_ranked && !isFriendlyRow) continue;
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

  // 先确保上一赛季（已结算）已按精确结束时间截断并锁定最终分，彻底防止新赛季（如 17 号）对局串入上一赛季
  let effectiveRawReports = Array.isArray(rawSeasonReports) ? [...rawSeasonReports] : [];
  const curStartMs = new Date(curSeason.startIso).getTime();
  const prevEndDefaultMs = new Date(prevSeasonInfo.endIso).getTime();

  if (!curSeason.isRestPeriod) {
    const existingPrev = effectiveRawReports.find((r) => getRankedSeasonByKey(r.season_key, customEndIso).key === prevSeasonInfo.key);
    const exPrevMeta = Array.isArray(existingPrev?.daily_summary)
      ? existingPrev.daily_summary.find((x) => x && x._meta === 'combat_stats')
      : null;
    const savedCutoffMs = exPrevMeta?.cutoffEndIso ? new Date(exPrevMeta.cutoffEndIso).getTime() : NaN;
    const prevCutoffCorrupted = Boolean(
      !exPrevMeta?.cutoffEndIso ||
      isNaN(savedCutoffMs) ||
      savedCutoffMs > curStartMs ||
      (prevSeasonInfo.customEndIso && exPrevMeta.cutoffEndIso !== prevSeasonInfo.endIso)
    );
    const needFinalizePrev = !existingPrev || existingPrev.end_elo === null || !exPrevMeta?.locked || prevCutoffCorrupted;
    if (needFinalizePrev) {
      try {
        const hasPrevBattles = await sbRequest(
          `battles?select=battle_date_cst&player_tag=eq.${encodeURIComponent(tag)}&battle_time=gte.${encodeURIComponent(prevSeasonInfo.startIso)}&battle_time=lt.${encodeURIComponent(prevSeasonInfo.endIso)}&is_ranked=eq.true&limit=1`
        );
        const hasPrevSnaps = await sbRequest(
          `snapshots?select=ranked_elo&player_tag=eq.${encodeURIComponent(tag)}&captured_at=gte.${encodeURIComponent(prevSeasonInfo.startIso)}&captured_at=lt.${encodeURIComponent(prevSeasonInfo.endIso)}&ranked_elo=not.is.null&limit=1`
        );
        if ((hasPrevBattles && hasPrevBattles.length > 0) || (hasPrevSnaps && hasPrevSnaps.length > 0)) {
          const finalizedPrev = await buildAndSaveSeasonReport(
            tag,
            prevSeasonInfo.key,
            prevSeasonInfo.title,
            existingPrev?.notes ?? null,
            customEndIso,
            prevSeasonInfo.endIso,
            true
          );
          if (finalizedPrev) {
            effectiveRawReports = [
              ...effectiveRawReports.filter((r) => r.season_key !== finalizedPrev.season_key),
              finalizedPrev,
            ];
          }
        }
      } catch (_) {}
    }
  }

  // 当前官方排位赛季统计 + 分数走势曲线（eloTrend）：
  // 凡是在上一赛季结束时间（effectivePrevEndIso）之后打的所有排位对局（含 17 号全天），一律归入新赛季！
  const savedPrevReport = effectiveRawReports.find(
    (r) => getRankedSeasonByKey(r.season_key, customEndIso).key === prevSeasonInfo.key
  );
  const savedPrevMeta = Array.isArray(savedPrevReport?.daily_summary)
    ? savedPrevReport.daily_summary.find((x) => x && x._meta === 'combat_stats')
    : null;
  const savedPrevCutoffMs = savedPrevMeta?.cutoffEndIso ? new Date(savedPrevMeta.cutoffEndIso).getTime() : NaN;
  const effectivePrevEndMs = (!isNaN(savedPrevCutoffMs) && savedPrevCutoffMs <= curStartMs)
    ? savedPrevCutoffMs
    : prevEndDefaultMs;
  const curSeasonBattleStartMs = curSeason.isRestPeriod ? curStartMs : effectivePrevEndMs;
  const curSeasonEndMs = new Date(curSeason.endIso).getTime();

  const currentSeasonBattles = (currentSeasonBattlesRaw || []).filter((b) => {
    const bt = new Date(b.battle_time).getTime();
    return bt >= curSeasonBattleStartMs && bt < curSeasonEndMs;
  });

  const currentSeasonSeries = groupBattlesIntoSeries(currentSeasonBattles, null, null);
  let curWins = 0, curLosses = 0, curDraws = 0, curMvp = 0, curDuration = 0;
  for (const s of currentSeasonSeries) {
    if (s.outcome === 'victory') curWins++;
    else if (s.outcome === 'defeat') curLosses++;
    else curDraws++;
    if (s.is_star_player) curMvp++;
    curDuration += s.duration || 0;
  }
  const curSeasonAgg = aggregateBySeries(currentSeasonSeries);

  // 新赛季快照窗口：从新赛季开季时间起（若玩家在开季前几小时就打了首局，则同步兼容到首局前 10 分钟，但不混入休赛日上一季残留分）
  const firstCurBattleMs = currentSeasonBattles.length
    ? new Date(currentSeasonBattles[0].battle_time).getTime()
    : Infinity;
  const snapWindowStartMs = curSeason.isRestPeriod
    ? curStartMs
    : Math.max(effectivePrevEndMs, Math.min(curStartMs, firstCurBattleMs - 10 * 60 * 1000));

  const seasonEloSnaps = (currentSeasonSnaps || []).filter((sn) => {
    if (typeof sn.ranked_elo !== 'number') return false;
    const t = new Date(sn.captured_at).getTime();
    return t >= snapWindowStartMs && t < curSeasonEndMs;
  });
  const eloTrend = [];
  for (const sn of seasonEloSnaps) {
    const cstDt = new Date(new Date(sn.captured_at).getTime() + CST_OFFSET_MS);
    const label = `${cstDt.toISOString().slice(5, 10)} ${cstDt.toISOString().slice(11, 16)}`;
    // 仅在排位分数发生变化时记录打点（忽略杯赛等导致的同分冗余快照）
    const prev = eloTrend[eloTrend.length - 1];
    if (!prev || prev.elo !== sn.ranked_elo) {
      eloTrend.push({
        time: sn.captured_at,
        date: sn.snap_date_cst,
        label,
        elo: sn.ranked_elo,
        rankName: sn.ranked_rank_name || '',
      });
    }
  }
  if (typeof curRankedElo === 'number') {
    const lastPt = eloTrend[eloTrend.length - 1];
    if (!lastPt || lastPt.elo !== curRankedElo) {
      const nowCst = new Date(Date.now() + CST_OFFSET_MS);
      eloTrend.push({
        time: new Date().toISOString(),
        date: getTodayCst(),
        label: `实时 ${nowCst.toISOString().slice(11, 16)}`,
        elo: curRankedElo,
        rankName: curRankedName || '',
      });
    }
  }

  const seasonStartElo = eloTrend.length ? eloTrend[0].elo : null;
  const seasonNetElo = seasonStartElo !== null && typeof curRankedElo === 'number' ? curRankedElo - seasonStartElo : null;

  // 若当前赛季刚结束并处于休赛期，自动归档锁定本季
  if (curSeason.isRestPeriod && (currentSeasonSeries.length > 0 || seasonEloSnaps.length > 0)) {
    const existingCur = effectiveRawReports.find((r) => getRankedSeasonByKey(r.season_key, customEndIso).key === curSeason.key);
    const exCurMeta = Array.isArray(existingCur?.daily_summary)
      ? existingCur.daily_summary.find((x) => x && x._meta === 'combat_stats')
      : null;
    if (!existingCur || existingCur.end_elo === null || !exCurMeta?.locked) {
      try {
        const finalized = await buildAndSaveSeasonReport(
          tag,
          curSeason.key,
          existingCur?.season_title || curSeason.title,
          existingCur?.notes ?? null,
          customEndIso,
          curSeason.endIso,
          true
        );
        if (finalized) {
          effectiveRawReports = [finalized, ...effectiveRawReports.filter((r) => r.season_key !== finalized.season_key)];
        }
      } catch (_) {}
    }
  }

  return res.status(200).json({
    isDeveloper: isDeveloperTag(sessionTag),
    profile: {
      tag: profile.player_tag,
      name: livePlayer?.name || profile.player_name || profile.player_tag,
      iconId: livePlayer?.icon?.id || profile.icon_id || 28000000,
      clubName: livePlayer?.club?.name || profile.club_name || '暂无战队',
      lastTrophies: livePlayer?.trophies ?? profile.last_trophies ?? 0,
      lastHighestTrophies: livePlayer?.highestTrophies ?? profile.last_highest_trophies ?? 0,
      lastRankedElo: curRankedElo,
      lastRankedRank: curRankedRank,
      lastRankedName: curRankedName,
      highestSeasonElo: seasonPeakElo,
      highestSeasonRank: seasonPeakRank,
      highestSeasonName: seasonPeakName,
      highestAllTimeElo: allTimePeakElo,
      highestAllTimeRank: allTimePeakRank,
      highestAllTimeName: allTimePeakName,
      fameTierName: liveMeta.fameTierName || null,
      expLevel: liveMeta.expLevel || 0,
      lastSyncAt: profile.last_sync_at,
    },
    isViewingOther,
    sessionTag,
    targetTag: tag,
    todayCst: getTodayCst(),
    selectedDate: targetDate,
    scope,
    daySummary: {
      total: daySeries.length,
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
      seasonNum: curSeason.seasonNum,
      seasonKey: curSeason.key,
      title: curSeason.title,
      shortTitle: curSeason.shortTitle,
      startIso: curSeason.startIso,
      endIso: curSeason.endIso,
      nextStartIso: curSeason.nextStartIso,
      nextEndIso: curSeason.nextEndIso,
      startDate: curSeason.startDateCst,
      endDate: curSeason.endDateCst,
      startHm: curSeason.startHmCst || '17:00',
      endHm: curSeason.endHmCst || '17:00',
      restEndIso: curSeason.restEndIso,
      isRestPeriod: Boolean(curSeason.isRestPeriod),
      restHoursLeft: curSeason.restHoursLeft || 0,
      customEndIso: curSeason.customEndIso || null,
      totalDays: curSeason.totalDays,
      elapsedDays: curSeason.elapsedDays,
      daysLeft: curSeason.daysLeft,
      total: currentSeasonSeries.length,
      wins: curWins,
      losses: curLosses,
      draws: curDraws,
      mvpCount: curMvp,
      startElo: seasonStartElo,
      durationSeconds: curDuration,
      winRate: curWins + curLosses > 0 ? Number(((curWins / (curWins + curLosses)) * 100).toFixed(1)) : 0,
      combatStats: curSeasonAgg.combatStats,
      currentElo: curRankedElo,
      currentRankName: curRankedName,
      peakElo: seasonPeakElo,
      peakRankName: seasonPeakName,
      peakRank: seasonPeakRank,
      netElo: seasonNetElo,
      eloTrend,
      topBrawlers: curSeasonAgg.allBrawlers,
      allBrawlers: curSeasonAgg.allBrawlers,
      topTeammates: curSeasonAgg.topTeammates.slice(0, 6),
      bestMaps: curSeasonAgg.bestMaps,
      worstMaps: curSeasonAgg.worstMaps,
      allMaps: curSeasonAgg.allMaps,
      dailySummary: curSeasonAgg.dailySummary,
    },
    seasonReports: normalizeSeasonReports(effectiveRawReports, curSeason, customEndIso),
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

  const livePlayer = await fetchPlayerOnly(tag).catch(() => null);
  const cachedLive = isDbConfigured() ? await getLiveProfileCache(tag) : null;
  if (livePlayer) {
    saveLiveProfileCache(tag, livePlayer).catch(() => null);
  }

  let profile = null;
  let yearBattles = [];
  let yearSnaps = [];
  let archivedSeasons = [];
  let latestFallbackSnap = null;

  if (isDbConfigured()) {
    const startDate = `${year}-01-01`;
    const endDate = `${year}-12-31`;
    const [pRows, bRows, sRows, srRows, fbSnapRows] = await Promise.all([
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
        `season_reports?player_tag=eq.${encodeURIComponent(tag)}&order=season_key.asc`
      ),
      sbRequest(
        `snapshots?player_tag=eq.${encodeURIComponent(tag)}&order=captured_at.desc&limit=1`
      ).catch(() => []),
    ]);
    profile = pRows?.[0] || null;
    yearBattles = bRows || [];
    yearSnaps = sRows || [];
    const wrappedCustomEnd = await resolveEffectiveSeasonEndIso(tag);
    archivedSeasons = normalizeSeasonReports(srRows || [], null, wrappedCustomEnd).filter((r) =>
      String(r.start_date || '').startsWith(String(year))
    );
    latestFallbackSnap = (yearSnaps && yearSnaps.length)
      ? yearSnaps[yearSnaps.length - 1]
      : (fbSnapRows?.[0] || null);
  }

  const liveMeta = livePlayer ? extractRankedMeta(livePlayer) : (cachedLive?.rankedMeta || {});
  const accountStats = livePlayer
    ? extractAccountRichStats(livePlayer)
    : (cachedLive?.accountStats || buildFallbackAccountStatsFromSnapshot(latestFallbackSnap));
  const isMaintenanceFallback = Boolean(!livePlayer && (cachedLive || latestFallbackSnap));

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

  // 判断云端追踪是否覆盖了该年度的绝大部分时间（如从 1 月下旬前就开始追踪）
  // 避免 11/12 月才开始绑定追踪、几天打了 60+ 局就被误判成“全年实测数据”
  const candDates = [];
  if (yearBattles.length && yearBattles[0].battle_date_cst) candDates.push(yearBattles[0].battle_date_cst);
  if (yearSnaps.length && yearSnaps[0].snap_date_cst) candDates.push(yearSnaps[0].snap_date_cst);
  if (profile?.created_at) {
    const createdCst = toCstInfo(new Date(profile.created_at)).dateStr;
    if (createdCst.startsWith(`${year}-`)) candDates.push(createdCst);
    else if (createdCst < `${year}-01-01`) candDates.push(`${year}-01-01`);
  }
  candDates.sort();
  const firstTrackedDate = candDates[0] || null;
  const coversFullYear = Boolean(firstTrackedDate && firstTrackedDate <= `${year}-01-25`);

  let totalYearHours;
  let displayMatches;
  let isEstimatedYear = false;

  if (baselineHours > 0) {
    // 用户在「补录基准」中手动填写了年度基准时长
    totalYearHours = Number((recordedHours + baselineHours).toFixed(1));
    displayMatches = coversFullYear
      ? yearSeries.length
      : Math.max(yearSeries.length, Math.round((totalYearHours * 60) / 2.45));
    isEstimatedYear = false;
  } else if (coversFullYear) {
    // 真正从年初追踪到年底的完整云端数据
    totalYearHours = recordedHours;
    displayMatches = yearSeries.length;
    isEstimatedYear = false;
  } else if (accountStats) {
    // 年中/年末才开始云端追踪：采用基于官方生涯胜场与经验等级的年度模型估算（且不低于已实录值）
    totalYearHours = Number(Math.max(accountStats.estYearHours || 0, recordedHours).toFixed(1));
    displayMatches = Math.max(accountStats.estYearMatches || 0, yearSeries.length);
    isEstimatedYear = true;
  } else {
    totalYearHours = recordedHours;
    displayMatches = yearSeries.length;
    isEstimatedYear = false;
  }

  const currentTrophies = livePlayer?.trophies ?? profile?.last_trophies ?? 0;
  const earliestSnapTrophies = yearSnaps.length ? yearSnaps[0].trophies : null;
  const hasManualBaselineTrophies =
    profile && profile.baseline_year === year && typeof profile.baseline_trophies === 'number';
  const baselineTrophies = hasManualBaselineTrophies
    ? profile.baseline_trophies
    : (coversFullYear ? earliestSnapTrophies : null);

  const trackedTrophyDelta =
    earliestSnapTrophies !== null ? currentTrophies - earliestSnapTrophies : null;
  let trophyGain;
  let isEstimatedGain;
  if (baselineTrophies !== null) {
    trophyGain = currentTrophies - baselineTrophies;
    isEstimatedGain = false;
  } else if (accountStats) {
    const estGain = Math.round(currentTrophies * (accountStats.estYearSharePct / 100));
    trophyGain = trackedTrophyDelta !== null ? Math.max(estGain, trackedTrophyDelta) : estGain;
    isEstimatedGain = true;
  } else {
    trophyGain = trackedTrophyDelta;
    isEstimatedGain = false;
  }

  let wins = 0, losses = 0, draws = 0, mvpCount = 0, rankedTotal = 0, rankedWins = 0, rankedLosses = 0;
  const hourly = Array(24).fill(0);
  const seasonLiveMap = {};

  for (const s of yearSeries) {
    if (s.outcome === 'victory') wins++;
    else if (s.outcome === 'defeat') losses++;
    else draws++;
    if (s.is_star_player) mvpCount++;
    if (typeof s.battle_hour_cst === 'number' && s.battle_hour_cst >= 0 && s.battle_hour_cst < 24) {
      hourly[s.battle_hour_cst]++;
    }

    if (s.is_ranked) {
      rankedTotal++;
      if (s.outcome === 'victory') rankedWins++;
      else if (s.outcome === 'defeat') rankedLosses++;

      const sInfo = getRankedSeasonByDate(new Date(s.battle_time));
      const sk = sInfo.key;
      if (!seasonLiveMap[sk]) {
        seasonLiveMap[sk] = {
          season_key: sk,
          season_title: sInfo.shortTitle,
          date_range: `${sInfo.startDateCst.slice(5)}~${sInfo.endDateCst.slice(5)}`,
          total_matches: 0, wins: 0, losses: 0, peak_elo: null, end_elo: null, peak_rank_name: null, source: 'auto',
        };
      }
      seasonLiveMap[sk].total_matches++;
      if (s.outcome === 'victory') seasonLiveMap[sk].wins++;
      else if (s.outcome === 'defeat') seasonLiveMap[sk].losses++;
    }
  }

  for (const sn of yearSnaps) {
    if (typeof sn.ranked_elo !== 'number') continue;
    const sInfo = getRankedSeasonByDate(new Date(sn.captured_at));
    const sk = sInfo.key;
    if (!seasonLiveMap[sk]) {
      seasonLiveMap[sk] = {
        season_key: sk,
        season_title: sInfo.shortTitle,
        date_range: `${sInfo.startDateCst.slice(5)}~${sInfo.endDateCst.slice(5)}`,
        total_matches: 0, wins: 0, losses: 0, peak_elo: sn.highest_season_elo || sn.ranked_elo, end_elo: sn.ranked_elo, peak_rank_name: sn.ranked_rank_name, source: 'auto',
      };
    } else {
      const cand = sn.highest_season_elo || sn.ranked_elo;
      if (seasonLiveMap[sk].peak_elo === null || cand > seasonLiveMap[sk].peak_elo) {
        seasonLiveMap[sk].peak_elo = cand;
        seasonLiveMap[sk].peak_rank_name = sn.ranked_rank_name || seasonLiveMap[sk].peak_rank_name;
      }
      seasonLiveMap[sk].end_elo = sn.ranked_elo;
    }
  }

  const mergedSeasons = {};
  if (profile && profile.baseline_year === year && Array.isArray(profile.baseline_seasons)) {
    for (const bs of profile.baseline_seasons) {
      if (!bs.season_key) continue;
      const sInfo = getRankedSeasonByKey(bs.season_key);
      mergedSeasons[sInfo.key] = {
        season_key: sInfo.key,
        season_title: bs.season_title || sInfo.shortTitle,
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
  const seasonsList = Object.values(mergedSeasons).sort((a, b) => {
    const na = Number(String(a.season_key).replace(/\D/g, '')) || 0;
    const nb = Number(String(b.season_key).replace(/\D/g, '')) || 0;
    return na - nb;
  });

  const agg = aggregateBySeries(yearSeries);

  // 1) 模式偏好统计（最爱模式 + 胜率神模式）
  const modeStatsMap = {};
  for (const s of yearSeries) {
    const mKey = String(s.mode || 'unknown');
    if (!modeStatsMap[mKey]) {
      modeStatsMap[mKey] = { mode: mKey, seriesCount: 0, wins: 0, losses: 0, mvp: 0 };
    }
    modeStatsMap[mKey].seriesCount++;
    if (s.outcome === 'victory') modeStatsMap[mKey].wins++;
    else if (s.outcome === 'defeat') modeStatsMap[mKey].losses++;
    if (s.is_star_player) modeStatsMap[mKey].mvp++;
  }
  const modeBreakdown = Object.values(modeStatsMap)
    .map((x) => ({
      ...x,
      winRate: x.wins + x.losses > 0 ? Number(((x.wins / (x.wins + x.losses)) * 100).toFixed(1)) : 0,
      mvpRate: x.seriesCount > 0 ? Number(((x.mvp / x.seriesCount) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.seriesCount - a.seriesCount || b.winRate - a.winRate);

  // 2) 单排 vs 组排对比：
  // 规则 A：连续两局及以上同队，从第二局开始算组排（第一局不算）；
  // 规则 B：队友在全年出现次数最多的 Top 5 中且出现次数 > 3，也算组排；其余算单排
  const normMateTag = (t) => String(t || '').toUpperCase().replace(/^#/, '');
  const mateFreqMap = new Map();
  for (const s of yearSeries) {
    const seenInSeries = new Set();
    for (const t of Array.isArray(s.teammates) ? s.teammates : []) {
      if (!t || t.is_me || !t.tag) continue;
      const k = normMateTag(t.tag);
      if (k && !seenInSeries.has(k)) {
        seenInSeries.add(k);
        mateFreqMap.set(k, (mateFreqMap.get(k) || 0) + 1);
      }
    }
  }
  const top5FrequentMates = new Set(
    Array.from(mateFreqMap.entries())
      .filter(([, cnt]) => cnt > 3)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([k]) => k)
  );

  let soloStats = { seriesCount: 0, wins: 0, losses: 0, mvp: 0 };
  let partyStats = { seriesCount: 0, wins: 0, losses: 0, mvp: 0 };
  let prevSeriesMateTags = new Set();

  for (const s of yearSeries) {
    const curMateTags = new Set(
      (Array.isArray(s.teammates) ? s.teammates : [])
        .filter((t) => t && !t.is_me && t.tag)
        .map((t) => normMateTag(t.tag))
        .filter(Boolean)
    );

    let isParty = false;
    for (const k of curMateTags) {
      if (prevSeriesMateTags.has(k) || top5FrequentMates.has(k)) {
        isParty = true;
        break;
      }
    }
    prevSeriesMateTags = curMateTags;

    const bucket = isParty ? partyStats : soloStats;
    bucket.seriesCount++;
    if (s.outcome === 'victory') bucket.wins++;
    else if (s.outcome === 'defeat') bucket.losses++;
    if (s.is_star_player) bucket.mvp++;
  }
  const finalizeSplit = (b) => ({
    ...b,
    winRate: b.wins + b.losses > 0 ? Number(((b.wins / (b.wins + b.losses)) * 100).toFixed(1)) : 0,
    mvpRate: b.seriesCount > 0 ? Number(((b.mvp / b.seriesCount) * 100).toFixed(1)) : 0,
  });
  const soloVsParty = {
    solo: finalizeSplit(soloStats),
    party: finalizeSplit(partyStats),
  };

  // 3) 整活/快乐英雄 & 隐藏王牌（出战 >= 2 局中胜率最高 vs 胜率最低）
  const multiPlayedBrawlers = (agg.allBrawlers || []).filter((b) => b.seriesCount >= 2);
  const clutchBrawler = [...multiPlayedBrawlers]
    .sort((a, b) => b.winRate - a.winRate || b.mvpRate - a.mvpRate || b.seriesCount - a.seriesCount)[0] || null;
  const funBrawler = [...multiPlayedBrawlers]
    .filter((b) => !clutchBrawler || b.name !== clutchBrawler.name)
    .sort((a, b) => a.winRate - b.winRate || b.seriesCount - a.seriesCount)[0] || null;

  // 4) 纯排位年度汇总（独立过滤 is_ranked === true，用于年度排位汇总页与纯排位高光/破防日）
  const rankedYearSeries = yearSeries.filter((s) => Boolean(s.is_ranked));
  const rankedAgg = aggregateBySeries(rankedYearSeries);
  const rankedDraws = rankedYearSeries.filter((s) => s.outcome !== 'victory' && s.outcome !== 'defeat').length;
  const rankedMvpCount = rankedYearSeries.filter((s) => Boolean(s.is_star_player)).length;
  const rankedDurationSec = rankedYearSeries.reduce((acc, s) => acc + (s.duration || 0), 0);
  const rankedHours = Number((rankedDurationSec / 3600).toFixed(1));
  const rankedNetElo = rankedYearSeries.reduce((acc, s) => acc + (typeof s.elo_change === 'number' ? s.elo_change : 0), 0);

  // 纯排位单排 vs 组排（与全模式一致的组排判定规则）
  const rankedMateFreqMap = new Map();
  for (const s of rankedYearSeries) {
    const seenInSeries = new Set();
    for (const t of Array.isArray(s.teammates) ? s.teammates : []) {
      if (!t || t.is_me || !t.tag) continue;
      const k = normMateTag(t.tag);
      if (k && !seenInSeries.has(k)) {
        seenInSeries.add(k);
        rankedMateFreqMap.set(k, (rankedMateFreqMap.get(k) || 0) + 1);
      }
    }
  }
  const rankedTop5Mates = new Set(
    Array.from(rankedMateFreqMap.entries())
      .filter(([, cnt]) => cnt > 3)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([k]) => k)
  );
  let rSoloStats = { seriesCount: 0, wins: 0, losses: 0, mvp: 0 };
  let rPartyStats = { seriesCount: 0, wins: 0, losses: 0, mvp: 0 };
  let rPrevMates = new Set();
  for (const s of rankedYearSeries) {
    const curMateTags = new Set(
      (Array.isArray(s.teammates) ? s.teammates : [])
        .filter((t) => t && !t.is_me && t.tag)
        .map((t) => normMateTag(t.tag))
        .filter(Boolean)
    );
    let isParty = false;
    for (const k of curMateTags) {
      if (rPrevMates.has(k) || rankedTop5Mates.has(k)) {
        isParty = true;
        break;
      }
    }
    rPrevMates = curMateTags;
    const bucket = isParty ? rPartyStats : rSoloStats;
    bucket.seriesCount++;
    if (s.outcome === 'victory') bucket.wins++;
    else if (s.outcome === 'defeat') bucket.losses++;
    if (s.is_star_player) bucket.mvp++;
  }
  const rankedSoloVsParty = {
    solo: finalizeSplit(rSoloStats),
    party: finalizeSplit(rPartyStats),
  };

  // 纯排位单日主力英雄映射
  const rankedDayHeroMap = {};
  for (const s of rankedYearSeries) {
    const d = s.battle_date_cst;
    if (!d || !s.brawler_name) continue;
    if (!rankedDayHeroMap[d]) rankedDayHeroMap[d] = {};
    rankedDayHeroMap[d][s.brawler_name] = (rankedDayHeroMap[d][s.brawler_name] || 0) + 1;
  }
  const attachRankedDayHero = (dayObj) => {
    if (!dayObj) return null;
    const heroes = rankedDayHeroMap[dayObj.date] || {};
    const topH = Object.entries(heroes).sort((a, b) => b[1] - a[1])[0];
    return { ...dayObj, topBrawler: topH ? topH[0] : null };
  };

  // 5) 月度活跃分布 & 历史最高奖杯
  const monthlyCounts = Array(12).fill(0);
  for (const s of yearSeries) {
    const mStr = String(s.battle_date_cst || '').slice(5, 7);
    const mIdx = Number(mStr) - 1;
    if (mIdx >= 0 && mIdx < 12) monthlyCounts[mIdx]++;
  }
  let peakTrophiesInYear = currentTrophies;
  for (const sn of yearSnaps) {
    if (typeof sn.trophies === 'number' && sn.trophies > peakTrophiesInYear) peakTrophiesInYear = sn.trophies;
  }

  // 6) 纯排位最长连胜 / 连败记录（基于云端已记录排位对局）
  let maxRecordedWinStreak = 0, curWinStreak = 0, maxRecordedLossStreak = 0, curLossStreak = 0;
  for (const s of rankedYearSeries) {
    if (s.outcome === 'victory') {
      curWinStreak++;
      if (curWinStreak > maxRecordedWinStreak) maxRecordedWinStreak = curWinStreak;
      curLossStreak = 0;
    } else if (s.outcome === 'defeat') {
      curLossStreak++;
      if (curLossStreak > maxRecordedLossStreak) maxRecordedLossStreak = curLossStreak;
      curWinStreak = 0;
    }
  }

  // 纯排位高光巅峰日 & 上头破防日（避免同一天同时当选）
  const rankedDays = [...(rankedAgg.dailySummary || [])];
  const bestDayRaw = rankedDays.length
    ? [...rankedDays].sort((a, b) => (b.wins - b.losses) - (a.wins - a.losses) || (b.eloDelta || 0) - (a.eloDelta || 0) || b.wins - a.wins)[0]
    : null;
  const bestDay = attachRankedDayHero(bestDayRaw);
  const worstPool = rankedDays.length >= 2 && bestDay
    ? rankedDays.filter((d) => d.date !== bestDay.date)
    : rankedDays.filter((d) => d.losses > d.wins);
  const worstDayRaw = worstPool.length
    ? [...worstPool].sort((a, b) => (a.wins - a.losses) - (b.wins - b.losses) || (a.eloDelta || 0) - (b.eloDelta || 0) || b.losses - a.losses)[0]
    : null;
  const worstDay = attachRankedDayHero(worstDayRaw);

  const rankedSummary = {
    totalMatches: rankedTotal,
    wins: rankedWins,
    losses: rankedLosses,
    draws: rankedDraws,
    winRate: rankedWins + rankedLosses > 0 ? Number(((rankedWins / (rankedWins + rankedLosses)) * 100).toFixed(1)) : 0,
    mvpCount: rankedMvpCount,
    activeDays: rankedDays.length,
    hours: rankedHours,
    netElo: rankedNetElo,
    combatStats: rankedAgg.combatStats,
    maxWinStreak: maxRecordedWinStreak,
    maxLossStreak: maxRecordedLossStreak,
    soloVsParty: rankedSoloVsParty,
    topBrawlers: (rankedAgg.topBrawlers || []).slice(0, 3),
    bestMap: (rankedAgg.bestMaps || [])[0] || null,
    worstMap: (rankedAgg.worstMaps || [])[0] || null,
    bestDay,
    worstDay,
  };

  let peakHour = 21, peakHourGames = 0;
  hourly.forEach((c, h) => { if (c > peakHourGames) { peakHourGames = c; peakHour = h; } });

  const snapByDay = {};
  for (const sn of yearSnaps) snapByDay[sn.snap_date_cst] = sn;
  const trophyTrend = Object.values(snapByDay)
    .sort((a, b) => a.snap_date_cst.localeCompare(b.snap_date_cst))
    .map((sn) => ({ date: sn.snap_date_cst, trophies: sn.trophies, rankedElo: sn.ranked_elo }));

  const liveBrawlers = livePlayer?.brawlers || [];
  const topByTrophies = liveBrawlers.length
    ? [...liveBrawlers]
        .sort((a, b) => (b.highestTrophies - a.highestTrophies) || (b.trophies - a.trophies))
        .slice(0, 6)
        .map((b) => ({
          id: b.id,
          name: b.name,
          trophies: b.trophies,
          highestTrophies: b.highestTrophies,
          power: b.power,
          maxWinStreak: b.maxWinStreak || 0,
          prestigeLevel: b.prestigeLevel || 0,
          hasHyper: Array.isArray(b.hyperCharges) && b.hyperCharges.length > 0,
        }))
    : (Array.isArray(cachedLive?.topByTrophies) ? cachedLive.topByTrophies : []);

  return res.status(200).json({
    year,
    isMaintenanceFallback,
    isTracked: Boolean(profile),
    trackingSince: profile?.created_at || null,
    player: {
      tag,
      name: livePlayer?.name || profile?.player_name || tag,
      iconId: livePlayer?.icon?.id || profile?.icon_id || 28000000,
      clubName: livePlayer?.club?.name || profile?.club_name || '暂无战队',
      currentTrophies,
      highestTrophies: livePlayer?.highestTrophies ?? profile?.last_highest_trophies ?? currentTrophies,
      currentRankedName: liveMeta.rankedRankName || profile?.last_ranked_name || '-',
      currentRankedElo: liveMeta.rankedElo ?? profile?.last_ranked_elo ?? null,
      currentRankedRank: liveMeta.rankedRank ?? null,
      seasonPeakName: liveMeta.highestSeasonRankedRankName || null,
      seasonPeakElo: liveMeta.highestSeasonRankedElo ?? null,
      peakRankedName: liveMeta.highestAllTimeRankedRankName || profile?.last_ranked_name || '-',
      peakRankedElo: liveMeta.highestAllTimeRankedElo ?? null,
      peakRankedRank: liveMeta.highestAllTimeRankedRank ?? null,
    },
    accountStats,
    metrics: {
      recordedMatches: yearSeries.length,
      displayMatches,
      isEstimatedYear,
      isEstimatedGain,
      wins, losses, draws,
      winRate: wins + losses > 0 ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0,
      mvpCount, rankedTotal, rankedWins, rankedLosses,
      rankedWinRate: rankedWins + rankedLosses > 0 ? Number(((rankedWins / (rankedWins + rankedLosses)) * 100).toFixed(1)) : 0,
      recordedHours, baselineHours, totalYearHours,
      baselineTrophies, trophyGain,
      peakHour, peakHourGames, hourly, monthlyCounts, bestDay, worstDay,
      peakTrophiesInYear,
      combatStats: agg.combatStats,
      maxRecordedWinStreak, maxRecordedLossStreak,
      soloVsParty,
    },
    modeBreakdown,
    clutchBrawler,
    funBrawler,
    rankedSummary,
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
        currentSeason: getRankedSeasonByDate(new Date()),
      });
    }

    if (action === 'auth' && req.method === 'POST') return await handleAuth(req, res);

    if (action === 'sync') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const sessionTag = verifySession(req);
      if (!sessionTag) return res.status(401).json({ error: '请先登录后再同步。' });
      const reqTarget = cleanPlayerTag(req.query.targetTag);
      const syncTag = reqTarget || sessionTag;
      const result = await syncPlayerToDb(syncTag);
      return res.status(200).json(result);
    }

    if (action === 'cron') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const expected = (process.env.CRON_SECRET || '').trim();
      const got = (req.headers['x-cron-secret'] || req.query.secret || '').toString().trim();
      if (!expected || got !== expected) return res.status(401).json({ error: 'CRON_SECRET 校验失败。' });
      const players = await sbRequest('tracked_players?select=player_tag');
      const followedRows = await sbRequest('followed_players?select=target_tag').catch(() => []);
      const adjFollowRows = await sbRequest('daily_adjustments?select=note&date_cst=eq.1970-01-01').catch(() => []);
      const tagSet = new Set((players || []).map((p) => p.player_tag).filter(Boolean));
      for (const fr of followedRows || []) {
        const ft = cleanPlayerTag(fr.target_tag);
        if (ft) tagSet.add(ft);
      }
      for (const ar of adjFollowRows || []) {
        try {
          const arr = JSON.parse(ar.note || '[]');
          for (const item of arr) {
            const ft = cleanPlayerTag(typeof item === 'string' ? item : item?.tag);
            if (ft) tagSet.add(ft);
          }
        } catch (_) {}
      }
      const results = [];
      for (const pTag of tagSet) {
        try {
          const r = await syncPlayerToDb(pTag);
          results.push({ ok: true, ...r });
        } catch (e) {
          results.push({ ok: false, tag: pTag, error: e.message });
        }
      }
      return res.status(200).json({ synced: results.length, results, timeCst: getTodayCst() });
    }

    if (action === 'dashboard') return await handleDashboard(req, res);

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

    if (action === 'set_series_elo' && req.method === 'POST') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const tag = verifySession(req);
      if (!tag) return res.status(401).json({ error: '请先登录。' });
      const body = await readJsonBody(req);
      const battleTime = String(body.battleTime || '').trim();
      if (!battleTime) return res.status(400).json({ error: '缺少对局时间标识。' });
      const eloChange = body.eloChange === '' || body.eloChange === null || body.eloChange === undefined
        ? null
        : Number(body.eloChange);
      await sbRequest(
        `battles?player_tag=eq.${encodeURIComponent(tag)}&battle_time=eq.${encodeURIComponent(battleTime)}`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: { series_elo_change: Number.isFinite(eloChange) ? eloChange : null },
        }
      );
      return res.status(200).json({ ok: true });
    }

    if (action === 'save_season_end' && req.method === 'POST') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const tag = verifySession(req);
      if (!tag) return res.status(401).json({ error: '请先登录。' });
      if (!isDeveloperTag(tag)) {
        return res.status(403).json({ error: '仅平台开发者可修改全站赛季时间。' });
      }
      const body = await readJsonBody(req);
      const rawEnd = String(body.endIso || '').trim();
      const validIso = rawEnd && !isNaN(new Date(rawEnd).getTime()) ? new Date(rawEnd).toISOString() : null;
      const targetSeasonKey = String(body.seasonKey || '').trim();
      const savedCfg = await setGlobalSeasonEndIso(validIso, tag, targetSeasonKey);
      try {
        await sbRequest(`tracked_players?player_tag=eq.${encodeURIComponent(tag)}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: { custom_season_end_iso: validIso },
        });
      } catch (_) {}

      const currentSeasonNow = getRankedSeasonByDate(new Date(), savedCfg);
      let settledReport = null;
      try {
        // 仅在上一赛季尚未锁定或已到达本季休赛结算点时自动结算锁定，绝不篡改已锁定的历史赛季
        const targetToSettle = currentSeasonNow.isRestPeriod
          ? currentSeasonNow
          : getRankedSeasonByKey(`S${currentSeasonNow.seasonNum - 1}`, savedCfg);
        if (targetToSettle && Date.now() >= new Date(targetToSettle.endIso).getTime()) {
          settledReport = await buildAndSaveSeasonReport(
            tag,
            targetToSettle.key,
            targetToSettle.title,
            null,
            savedCfg,
            targetToSettle.endIso,
            Boolean(currentSeasonNow.isRestPeriod)
          );
        }
      } catch (_) {}

      return res.status(200).json({
        ok: true,
        customSeasonEndIso: validIso,
        currentSeason: currentSeasonNow,
        settledSeasonKey: settledReport?.season_key || null,
        globalSynced: true,
        persisted: true,
      });
    }

    if (action === 'dev_overview') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const tag = verifySession(req);
      if (!tag || !isDeveloperTag(tag)) {
        return res.status(403).json({ error: '无权访问开发者控制台。' });
      }
      const t0 = Date.now();
      const [allPlayers, globalIso] = await Promise.all([
        sbRequest('tracked_players?select=player_tag&limit=500').catch(() => []),
        getGlobalSeasonEndIso(),
      ]);
      return res.status(200).json({
        ok: true,
        latencyMs: Date.now() - t0,
        trackedCount: Array.isArray(allPlayers) ? allPlayers.length : 0,
        globalSeasonEndIso: globalIso,
      });
    }

    if (action === 'archive_season' && req.method === 'POST') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const tag = verifySession(req);
      if (!tag) return res.status(401).json({ error: '请先登录。' });
      const body = await readJsonBody(req);
      const seasonKey = String(body.seasonKey || '').trim() || getRankedSeasonByDate(new Date()).key;
      const notesParam = body.keepNotes ? null : body.notes;
      const rawEndIso = String(body.endIso || '').trim();
      const explicitEndIso = rawEndIso && !isNaN(new Date(rawEndIso).getTime()) ? new Date(rawEndIso).toISOString() : null;
      const force = Boolean(body.force);
      const saved = await buildAndSaveSeasonReport(tag, seasonKey, body.seasonTitle, notesParam, null, explicitEndIso, force);
      return res.status(200).json({ ok: true, report: saved });
    }

    if (action === 'delete_season_report' && req.method === 'POST') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const tag = verifySession(req);
      if (!tag) return res.status(401).json({ error: '请先登录。' });
      const body = await readJsonBody(req);
      const rawKey = String(body.rawSeasonKey || '').trim();
      if (!rawKey) return res.status(400).json({ error: '缺少赛季标识。' });
      await sbRequest(
        `season_reports?player_tag=eq.${encodeURIComponent(tag)}&season_key=eq.${encodeURIComponent(rawKey)}`,
        { method: 'DELETE', headers: { Prefer: 'return=minimal' } }
      );
      return res.status(200).json({ ok: true });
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

    if (action === 'wrapped') return await handleWrapped(req, res);

    if (action === 'search_player') {
      const tTag = cleanPlayerTag(req.query.tag);
      if (!tTag) return res.status(400).json({ error: '请输入有效的玩家标签（如 #2PP）。' });
      const targetProfile = await fetchPlayerOnly(tTag);
      if (!checkTargetEligibility(targetProfile)) {
        return res.status(400).json({ error: '未搜索到符合条件的玩家，请核对标签后重试。' });
      }
      const rm = extractRankedMeta(targetProfile);
      return res.status(200).json({
        player: {
          tag: tTag,
          name: targetProfile.name || tTag,
          iconId: targetProfile.icon?.id || 28000000,
          clubName: targetProfile.club?.name || '',
          trophies: typeof targetProfile.trophies === 'number' ? targetProfile.trophies : 0,
          highestTrophies: typeof targetProfile.highestTrophies === 'number' ? targetProfile.highestTrophies : 0,
          rankedElo: rm.rankedElo ?? rm.highestSeasonRankedElo ?? null,
          rankedRank: rm.rankedRank ?? null,
          rankedName: rm.rankedRankName || rm.highestSeasonRankedRankName || null,
          peakRankedElo: rm.highestAllTimeRankedElo ?? null,
          peakRankedRank: rm.highestAllTimeRankedRank ?? null,
          peakRankedName: rm.highestAllTimeRankedRankName || null,
        },
      });
    }

    if (action === 'follows') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const ownerTag = verifySession(req);
      if (!ownerTag) return res.status(401).json({ error: '请先登录后再查看关注列表。' });
      const items = await getFollowedListForOwner(ownerTag);
      return res.status(200).json({ ownerTag, items });
    }

    if (action === 'follow' && req.method === 'POST') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const ownerTag = verifySession(req);
      if (!ownerTag) return res.status(401).json({ error: '请先登录后再添加关注。' });
      const body = await readJsonBody(req);
      const tTag = cleanPlayerTag(body?.tag || body?.targetTag);
      if (!tTag) return res.status(400).json({ error: '请输入有效的玩家标签（如 #2PP）。' });

      const targetProfile = await fetchPlayerOnly(tTag);
      if (!checkTargetEligibility(targetProfile)) {
        return res.status(400).json({ error: '暂不支持添加该玩家，请核对标签后重试。' });
      }

      const saved = await addFollowForOwner(ownerTag, {
        tag: tTag,
        name: targetProfile.name || tTag,
        iconId: targetProfile.icon?.id || 28000000,
        clubName: targetProfile.club?.name || '',
      });
      let syncInfo = null;
      try {
        syncInfo = await syncPlayerToDb(saved.tag);
      } catch (e) {
        syncInfo = { syncWarning: e.message };
      }
      const items = await getFollowedListForOwner(ownerTag);
      return res.status(200).json({ ok: true, item: saved, items, sync: syncInfo });
    }

    if (action === 'unfollow' && req.method === 'POST') {
      if (!isDbConfigured()) return res.status(500).json({ error: '未配置 Supabase 数据库。' });
      const ownerTag = verifySession(req);
      if (!ownerTag) return res.status(401).json({ error: '请先登录。' });
      const body = await readJsonBody(req);
      const tTag = cleanPlayerTag(body.tag || body.targetTag);
      if (!tTag) return res.status(400).json({ error: '缺少目标玩家标签。' });
      await removeFollowForOwner(ownerTag, tTag);
      const items = await getFollowedListForOwner(ownerTag);
      return res.status(200).json({ ok: true, items });
    }

    return res.status(400).json({ error: `未知请求类型 action=${action}` });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || '服务端内部错误' });
  }
};
