// Vercel Serverless Unified API: /api/brawl (v28 - 对称电竞战报 DPS/KDA/全额伤害 + 赛季与单英雄 MVP率/综合KD/场均DPS)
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

// 按用户设定的结束时间锚点（周几 + 几点几分，北京时间），自动推算某年某月的对应赛季结束时间
function getCustomMonthEndUtc(year, month1Based, anchorCst) {
  const targetDow = anchorCst.getUTCDay();
  const targetH = anchorCst.getUTCHours();
  const targetMin = anchorCst.getUTCMinutes();
  const baseThu = getThirdThursdayUtc(year, month1Based);
  const baseCst = new Date(baseThu.getTime() + CST_OFFSET_MS);
  const baseDow = baseCst.getUTCDay();
  let diffDays = targetDow - baseDow;
  if (diffDays > 3) diffDays -= 7;
  if (diffDays < -3) diffDays += 7;
  const resCstMs = Date.UTC(year, month1Based - 1, baseCst.getUTCDate() + diffDays, targetH, targetMin, 0);
  return new Date(resCstMs - CST_OFFSET_MS);
}

function getRankedSeasonByDate(dateObj, customEndIso = null) {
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
  let endUtc = getThirdThursdayUtc(ny, nm);
  let restEndUtc = new Date(endUtc.getTime() + 86400000);
  let isRestPeriod = false;

  if (customEndIso) {
    const parsedCustom = new Date(customEndIso);
    if (!isNaN(parsedCustom.getTime())) {
      const customRestEnd = new Date(parsedCustom.getTime() + 86400000);
      if (dt.getTime() < customRestEnd.getTime() && parsedCustom.getTime() > startUtc.getTime()) {
        endUtc = parsedCustom;
        restEndUtc = customRestEnd;
      } else if (dt.getTime() >= customRestEnd.getTime()) {
        const anchorCst = new Date(parsedCustom.getTime() + CST_OFFSET_MS);
        let ay = anchorCst.getUTCFullYear();
        let am = anchorCst.getUTCMonth() + 1;
        let prevRestEnd = customRestEnd;
        for (let step = 0; step < 36; step++) {
          am += 1;
          if (am > 12) { am = 1; ay += 1; }
          const nextEnd = getCustomMonthEndUtc(ay, am, anchorCst);
          const nextRestEnd = new Date(nextEnd.getTime() + 86400000);
          if (dt.getTime() < nextRestEnd.getTime()) {
            startUtc = prevRestEnd;
            endUtc = nextEnd;
            restEndUtc = nextRestEnd;
            y = ay;
            m = am - 1;
            if (m < 1) { m = 12; y -= 1; }
            break;
          }
          prevRestEnd = nextRestEnd;
        }
      }
    }
  }

  isRestPeriod = dt.getTime() >= endUtc.getTime() && dt.getTime() < restEndUtc.getTime();

  const seasonNum = (y - 2026) * 12 + m + 40;
  const key = `S${seasonNum}`;
  const startCstDt = new Date(startUtc.getTime() + CST_OFFSET_MS);
  const endCstDt = new Date(endUtc.getTime() + CST_OFFSET_MS);
  const restEndCstDt = new Date(restEndUtc.getTime() + CST_OFFSET_MS);
  const startCst = startCstDt.toISOString().slice(0, 10);
  const endCst = endCstDt.toISOString().slice(0, 10);
  const startHmCst = startCstDt.toISOString().slice(11, 16);
  const endHmCst = endCstDt.toISOString().slice(11, 16);
  const restEndHmCst = restEndCstDt.toISOString().slice(11, 16);

  const totalDays = Math.max(1, Math.round((endUtc.getTime() - startUtc.getTime()) / 86400000));
  const elapsedDays = Math.max(0, Math.min(totalDays, Math.floor((Date.now() - startUtc.getTime()) / 86400000)));
  const daysLeft = isRestPeriod
    ? 0
    : Math.max(0, Math.ceil((endUtc.getTime() - Date.now()) / 86400000));
  const restHoursLeft = isRestPeriod
    ? Math.max(1, Math.ceil((restEndUtc.getTime() - Date.now()) / 3600000))
    : 0;

  return {
    seasonNum,
    key,
    title: `第 ${seasonNum} 赛季 (${startCst.slice(5).replace('-', '/')} – ${endCst.slice(5).replace('-', '/')})`,
    shortTitle: `S${seasonNum} 赛季`,
    startIso: startUtc.toISOString(),
    endIso: endUtc.toISOString(),
    restEndIso: restEndUtc.toISOString(),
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

async function getGlobalSeasonEndIso() {
  if (!isDbConfigured()) return null;
  try {
    const rows = await sbRequest(
      `daily_adjustments?select=note&player_tag=eq.${encodeURIComponent(GLOBAL_SEASON_CONFIG_TAG)}&date_cst=eq.${GLOBAL_SEASON_CONFIG_DATE}&limit=1`
    );
    const raw = rows?.[0]?.note || '';
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const iso = typeof parsed === 'string' ? parsed : (parsed?.customSeasonEndIso || '');
    return iso && !isNaN(new Date(iso).getTime()) ? new Date(iso).toISOString() : null;
  } catch (_) {
    return null;
  }
}

async function setGlobalSeasonEndIso(validIso, updatedByTag = '') {
  if (!isDbConfigured()) return false;
  const nowIso = new Date().toISOString();
  const payloadNote = JSON.stringify({
    customSeasonEndIso: validIso || null,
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
  return true;
}

async function resolveEffectiveSeasonEndIso(playerTag = '') {
  const globalIso = await getGlobalSeasonEndIso();
  if (globalIso) return globalIso;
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
    : (p.brawler?.stats && typeof p.brawler.stats === 'object' ? p.brawler.s