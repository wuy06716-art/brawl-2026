// Vercel Serverless Function: /api/brawl?tag=2PP
// 通过 RoyaleAPI 固定 IP 代理转发官方 Brawl Stars API
// 官方 API Key 白名单 IP 需绑定: 45.79.218.79

const PROXY_BASE = 'https://bsproxy.royaleapi.dev/v1';

async function safeFetchJson(url, headers) {
  try {
    const resp = await fetch(url, { headers });
    if (!resp.ok) return null;
    return await resp.json();
  } catch (_) {
    return null;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const rawTag = (req.query.tag || '').toString().trim();
  if (!rawTag) {
    return res.status(400).json({ error: '请提供玩家标签（例如 #2PP 或 2PP）' });
  }

  const apiKey = (process.env.BRAWL_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(500).json({
      error: '服务端未配置 BRAWL_API_KEY 环境变量。请在 Vercel 项目 Settings -> Environment Variables 中添加 BRAWL_API_KEY 并重新部署。',
    });
  }

  const cleanTag = rawTag
    .replace(/^#/, '')
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[^0289PYLQGRJCUV]/g, '');

  if (cleanTag.length < 3) {
    return res.status(400).json({ error: '玩家标签格式不正确，请核对游戏内头像下方的 #标签。' });
  }

  const encodedTag = encodeURIComponent(`#${cleanTag}`);
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
  };

  try {
    const [playerResp, logResp, allBrawlersResp] = await Promise.all([
      fetch(`${PROXY_BASE}/players/${encodedTag}`, { headers }),
      fetch(`${PROXY_BASE}/players/${encodedTag}/battlelog`, { headers }),
      safeFetchJson(`${PROXY_BASE}/brawlers`, headers),
    ]);

    if (!playerResp.ok) {
      const status = playerResp.status;
      if (status === 404) {
        return res.status(404).json({ error: `未找到标签 #${cleanTag} 对应的玩家（注意：官方接口仅支持国际服）。` });
      }
      if (status === 403) {
        return res.status(403).json({
          error: 'API Key 鉴权失败 (403)。请确认 Token 未填错且白名单 IP 已设为 45.79.218.79。',
        });
      }
      if (status === 503) {
        return res.status(503).json({ error: 'Supercell 官方服务器正在维护中，请稍后再试。' });
      }
      const errText = await playerResp.text();
      return res.status(status).json({ error: `官方接口返回错误 (${status})`, detail: errText.slice(0, 200) });
    }

    const player = await playerResp.json();
    let battlelog = [];
    if (logResp.ok) {
      const logJson = await logResp.json();
      battlelog = Array.isArray(logJson.items) ? logJson.items : [];
    }

    // 顺带拉取所在战队详情（用于计算队内排名）
    let club = null;
    if (player.club && player.club.tag) {
      const encodedClubTag = encodeURIComponent(player.club.tag);
      club = await safeFetchJson(`${PROXY_BASE}/clubs/${encodedClubTag}`, headers);
    }

    const totalGameBrawlers = Array.isArray(allBrawlersResp?.items)
      ? allBrawlersResp.items.length
      : null;

    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    return res.status(200).json({
      player,
      battlelog,
      club,
      totalGameBrawlers,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    return res.status(502).json({
      error: '请求代理接口超时或失败，请稍后重试。',
      detail: err.message,
    });
  }
};
