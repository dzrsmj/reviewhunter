// 本地测试服务器 — 零依赖
// 用法：node server.js
// 然后访问 http://localhost:3456

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 3456;

// ====== 嵌入式 analyze 逻辑（同 api/analyze.js，适配 Node.js） ======
const ITUNES_SEARCH = 'https://itunes.apple.com/search';
const APP_STORE_RSS = 'https://itunes.apple.com/COUNTRY/rss/customerreviews/page=PAGE/id=APPID/sortBy=mostRecent/json';
const DEEPSEEK_API = 'https://api.deepseek.com/v1/chat/completions';

function detectProvider(apiKey) {
  if (apiKey.startsWith('sk-ant-')) return 'anthropic';
  return 'deepseek';
}

function parseReviewEntry(entry) {
  try {
    return {
      id: entry?.id?.label || '',
      rating: parseInt(entry?.['im:rating']?.label) || 3,
      title: entry?.title?.label || '',
      content: entry?.content?.label || '',
      author: entry?.author?.name?.label || '',
      date: entry?.updated?.label || '',
    };
  } catch { return null; }
}

function isSpam(text) {
  if (text.length < 6) return true;
  if (/^(好|差|不错|还行|垃圾|good|bad|nice|ok|great)+$/i.test(text)) return true;
  if (/^[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\s]+$/u.test(text)) return true;
  return false;
}

async function analyzeWithClaude(negativeReviews, positiveReviews, apiKey) {
  const negSamples = negativeReviews.slice(0, 80);
  const reviewTexts = negSamples.map(r =>
    `[${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}] ${r.title} | ${r.content.slice(0, 300)}`
  ).join('\n---\n');

  const posTexts = positiveReviews.slice(0, 5).map(r =>
    `[${'★'.repeat(r.rating)}] ${r.content.slice(0, 150)}`
  ).join('\n');

  const prompt = `你是一个产品机会分析师。分析以下 App Store 用户差评，找出产品机会。

## 差评列表（共${negSamples.length}条）
${reviewTexts}

## 少量好评参考
${posTexts || '（无）'}

## 请按以下格式输出JSON（不要输出其他内容）：

{
  "appInsight": "一句话总结这个App的核心问题",
  "painPoints": [
    {
      "category": "问题类别（如：崩溃卡顿 / 功能缺失 / 定价不满 / 体验糟糕 / 广告太多 / 数据丢失）",
      "severity": 5,
      "frequency": 12,
      "sampleQuote": "一条代表性差评原文",
      "description": "这个问题的具体表现"
    }
  ],
  "topOpportunities": [
    {
      "title": "产品机会名称（简短）",
      "problemSolved": "解决的痛点",
      "whyExistingFails": "现有产品为什么没解决好",
      "suggestedMVP": "建议的最简可行产品形态",
      "difficulty": "低/中/高",
      "priority": "高/中/低"
    }
  ],
  "summary": "3句话总结：什么需求、为什么有机会、建议第一步做什么"
}

规则：
- painPoints 按 severity × frequency 排序，只列前5个
- topOpportunities 只列真正有差异化空间的，最多4个
- 用中文输出
- 只输出JSON，不要任何其他文字`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 55000);

  try {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 4096,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: controller.signal,
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error?.message || `Anthropic API 返回 ${resp.status}`);
    }

    const data = await resp.json();
    const text = data?.content?.[0]?.text || '';

    try {
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) return JSON.parse(jsonMatch[0]);
    } catch {}
    return { rawAnalysis: text };
  } finally {
    clearTimeout(timeout);
  }
}

async function analyzeWithDeepSeek(negativeReviews, positiveReviews, apiKey) {
  const negSamples = negativeReviews.slice(0, 80);
  const reviewTexts = negSamples.map(r =>
    `[${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}] ${r.title} | ${r.content.slice(0, 300)}`
  ).join('\n---\n');

  const posTexts = positiveReviews.slice(0, 5).map(r =>
    `[${'★'.repeat(r.rating)}] ${r.content.slice(0, 150)}`
  ).join('\n');

  const systemPrompt = `你是一个产品机会分析师。分析 App Store 用户差评，找出产品机会。用中文输出。只输出JSON，不要任何其他文字。`;

  const userPrompt = `## 差评列表（共${negSamples.length}条）
${reviewTexts}

## 少量好评参考
${posTexts || '（无）'}

请输出JSON：
{
  "appInsight": "一句话总结这个App的核心问题",
  "painPoints": [{ "category": "...", "severity": 5, "frequency": 12, "sampleQuote": "...", "description": "..." }],
  "topOpportunities": [{ "title": "...", "problemSolved": "...", "whyExistingFails": "...", "suggestedMVP": "...", "difficulty": "低/中/高", "priority": "高/中/低" }],
  "summary": "3句话总结"
}
规则：painPoints最多5个，topOpportunities最多4个，只输出JSON。`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 55000);

  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        max_tokens: 4096,
        temperature: 0.3,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error?.message || `DeepSeek API 返回 ${resp.status}`);
    }

    const data = await resp.json();
    const text = data?.choices?.[0]?.message?.content || '';

    try {
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) return JSON.parse(jsonMatch[0]);
    } catch {}
    return { rawAnalysis: text };
  } finally {
    clearTimeout(timeout);
  }
}

// ====== App 名称搜索 ======

async function searchAppByName(appName, country) {
  const url = `${ITUNES_SEARCH}?term=${encodeURIComponent(appName)}&country=${country}&entity=software&limit=15`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`iTunes Search 失败: ${resp.status}`);
  const data = await resp.json();
  const apps = (data.results || []).filter(a => a.trackId);
  if (apps.length === 0) return { error: `未找到"${appName}"相关的应用，试试换一个关键词` };
  return {
    query: appName,
    matches: apps.map(a => ({
      appId: a.trackId,
      appName: a.trackName,
      bundleId: a.bundleId,
      rating: a.averageUserRating || 0,
      ratingCount: a.userRatingCount || 0,
      genre: a.primaryGenreName || '',
      iconUrl: a.artworkUrl100 || '',
      version: a.version || '',
    })),
  };
}

// ====== 品类扫描 ======

async function categoryScan(searchTerm, country, apiKey, provider) {
  const searchUrl = `${ITUNES_SEARCH}?term=${encodeURIComponent(searchTerm)}&country=${country}&entity=software&limit=30`;
  const searchResp = await fetch(searchUrl);
  if (!searchResp.ok) throw new Error(`iTunes Search 失败: ${searchResp.status}`);
  const searchData = await searchResp.json();
  const apps = (searchData.results || []).filter(a => a.trackId);

  if (apps.length === 0) return { error: `未找到与"${searchTerm}"相关的应用` };

  console.log(`  找到 ${apps.length} 个App，正在批量抓取差评...`);

  // 并行抓取（每批5个）
  const appResults = [];
  for (let i = 0; i < apps.length; i += 5) {
    const batch = apps.slice(i, i + 5);
    const batchResults = await Promise.all(batch.map(app => fetchAppReviews(app)));
    appResults.push(...batchResults);
    console.log(`  进度: ${Math.min(i + 5, apps.length)}/${apps.length}`);
  }

  const ranked = appResults
    .map(app => ({ ...app, opportunityScore: calcOpportunityScore(app) }))
    .filter(a => a.totalReviews >= 10)
    .sort((a, b) => b.opportunityScore - a.opportunityScore);

  console.log(`  有效扫描: ${ranked.length} 个App，开始AI聚合分析...`);

  const topApps = ranked.slice(0, 15);
  const allNegReviews = [];
  topApps.forEach(app => {
    app.negativeReviews.forEach(r => {
      allNegReviews.push({
        appName: app.appName,
        rating: r.rating,
        text: (r.title + ' ' + r.content).slice(0, 300),
      });
    });
  });

  let categoryInsight = null;
  if (allNegReviews.length >= 15) {
    try {
      categoryInsight = await analyzeCategory(searchTerm, topApps, allNegReviews, apiKey, provider);
    } catch (e) {
      console.log(`  AI聚合分析失败: ${e.message}（App排行数据仍可用）`);
      categoryInsight = { error: e.message };
    }
  }

  return {
    searchTerm,
    totalAppsFound: apps.length,
    appsScanned: ranked.length,
    totalNegReviews: allNegReviews.length,
    appRanking: ranked.map(a => ({
      appId: a.appId,
      appName: a.appName,
      rating: a.avgRating,
      ratingCount: a.totalReviews,
      negRate: a.negRate,
      topComplaint: a.topComplaint,
      opportunityScore: a.opportunityScore,
      iconUrl: a.iconUrl,
    })),
    categoryInsight,
  };
}

async function fetchAppReviews(app) {
  const appId = app.trackId, appName = app.trackName;
  const avgRating = app.averageUserRating || 0;
  const ratingCount = app.userRatingCount || 0;
  const iconUrl = app.artworkUrl100 || '';

  let allReviews = [];
  for (const country of ['cn', 'us']) {
    try {
      const url = APP_STORE_RSS.replace('COUNTRY', country).replace('PAGE', '1').replace('APPID', appId);
      const resp = await fetch(url, { headers: { 'Accept': 'application/json' } });
      if (!resp.ok) continue;
      const data = await resp.json();
      const entries = data?.feed?.entry || [];
      const parsed = entries.map(parseReviewEntry).filter(Boolean);
      allReviews.push(...parsed);
      if (allReviews.length >= 30) break;
    } catch { continue; }
  }

  const negativeReviews = allReviews.filter(r => {
    const text = (r.title + ' ' + r.content).trim();
    return r.rating <= 3 && text.length >= 8 && !isSpam(text);
  });

  const complaintWords = {};
  negativeReviews.forEach(r => {
    const text = (r.title + ' ' + r.content).toLowerCase();
    ['闪退','崩溃','卡顿','广告','收费','订阅','贵','慢','同步','丢失','闪退','bug','难用','复杂','找不到','删','垃圾','闪退','黑屏','耗电'].forEach(w => {
      if (text.includes(w)) complaintWords[w] = (complaintWords[w] || 0) + 1;
    });
  });
  const topComplaint = Object.entries(complaintWords).sort((a,b) => b[1]-a[1]).slice(0,3).map(([w,c]) => `${w}(${c})`).join(' ');

  return {
    appId, appName, iconUrl, avgRating,
    totalReviews: allReviews.length,
    negativeCount: negativeReviews.length,
    negRate: allReviews.length > 0 ? Math.round(negativeReviews.length / allReviews.length * 100) : 0,
    negativeReviews, topComplaint: topComplaint || '无明显抱怨',
  };
}

function calcOpportunityScore(app) {
  const negRateFactor = app.negRate / 100;
  const volumeFactor = Math.min(app.totalReviews / 100, 1);
  const lowRatingBonus = app.avgRating < 3.5 ? 1.5 : app.avgRating < 4.0 ? 1.0 : 0.5;
  const hasNegatives = app.negativeCount >= 3 ? 1.0 : 0.2;
  return Math.round(negRateFactor * volumeFactor * lowRatingBonus * hasNegatives * 100);
}

async function analyzeCategory(searchTerm, topApps, allNegReviews, apiKey, provider) {
  const appSummaries = topApps.slice(0, 10).map(a =>
    `【${a.appName}】评分${a.avgRating} 评论${a.totalReviews}条 差评率${a.negRate}% 主要抱怨: ${a.topComplaint || '无'}`
  ).join('\n');

  const sampleReviews = [];
  const seenApps = new Set();
  for (const r of allNegReviews) {
    if (!seenApps.has(r.appName) || seenApps.size < 15) {
      sampleReviews.push(`[${r.appName}] [${'★'.repeat(r.rating)}星] ${r.text}`);
      seenApps.add(r.appName);
    }
    if (sampleReviews.length >= 40) break;
  }

  const systemPrompt = `你是一个产品机会分析师，擅长从竞品差评中发现品类空白。用中文输出。只输出JSON。`;
  const userPrompt = `分析「${searchTerm}」这个品类的 App Store 现状，找出产品机会。

## 品类App概况
${appSummaries}

## 代表性差评样本（跨${seenApps.size}个App）
${sampleReviews.join('\n---\n')}

请输出JSON：
{
  "categorySummary": "这个品类的一句话现状总结",
  "commonPainPoints": [
    { "painPoint": "全品类共同痛点", "affectedAppCount": 12, "severity": 4, "description": "具体表现" }
  ],
  "marketGaps": [
    { "gap": "市场空白", "whyNobodyDoes": "为什么现有产品都没解决", "targetUsers": "目标用户画像", "suggestedProduct": "建议做什么产品", "mvpHint": "MVP最简形态", "difficulty": "低/中/高", "potentialScore": 5 }
  ],
  "topPick": { "name": "最推荐做的产品", "reason": "为什么（2句话）" },
  "verdict": "这个品类值不值得做？一句话"
}
规则：commonPainPoints最多4个，marketGaps最多3个，potentialScore 1-5分。用中文。只输出JSON。`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);
  try {
    let text;
    if (provider === 'anthropic') {
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 4096, messages: [{ role: 'user', content: systemPrompt + '\n\n' + userPrompt }] }),
        signal: controller.signal,
      });
      if (!resp.ok) { const err = await resp.json().catch(() => ({})); throw new Error(err.error?.message || `API ${resp.status}`); }
      const data = await resp.json();
      text = data?.content?.[0]?.text || '';
    } else {
      const resp = await fetch(DEEPSEEK_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({ model: 'deepseek-chat', max_tokens: 4096, temperature: 0.3, messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }] }),
        signal: controller.signal,
      });
      if (!resp.ok) { const err = await resp.json().catch(() => ({})); throw new Error(err.error?.message || `API ${resp.status}`); }
      const data = await resp.json();
      text = data?.choices?.[0]?.message?.content || '';
    }
    try { const m = text.match(/\{[\s\S]*\}/); if (m) return JSON.parse(m[0]); } catch {}
    return { rawAnalysis: text };
  } finally { clearTimeout(timeout); }
}

// ====== HTTP Server ======
const server = http.createServer(async (req, res) => {
  // CORS headers for all responses
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Api-Key');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // API endpoint
  if (req.method === 'POST' && req.url.split('?')[0] === '/api/analyze') {
    const apiKey = req.headers['x-api-key'];
    if (!apiKey) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '请提供 API Key（Anthropic 或 DeepSeek）' }));
      return;
    }

    const provider = detectProvider(apiKey);

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { appId, country = 'cn', mode = 'auto', manualReviews = '', searchTerm = '', appName = '' } = JSON.parse(body);

        // ====== App 名称搜索模式 ======
        if (mode === 'searchApp') {
          if (!appName) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '请输入 App 名称' }));
            return;
          }
          try {
            const results = await searchAppByName(appName, country);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(results));
          } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '搜索失败：' + e.message }));
          }
          return;
        }

        // ====== 品类扫描模式 ======
        if (mode === 'category') {
          if (!searchTerm) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '请输入搜索关键词' }));
            return;
          }
          try {
            console.log(`\n🔍 品类扫描: "${searchTerm}"`);
            const result = await categoryScan(searchTerm, country, apiKey, provider);
            if (result.error) {
              res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
            } else {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result, null, 2));
            }
          } catch (e) {
            console.error('品类扫描失败:', e.message);
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '品类扫描失败：' + e.message }));
          }
          return;
        }

        let reviews = [];

        if (mode === 'manual') {
          reviews = manualReviews
            .split('\n')
            .map(line => line.trim())
            .filter(line => line.length > 10)
            .map((text, i) => ({ id: i, rating: 2, title: '', content: text, author: '', date: '' }));
        } else {
          if (!appId) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '请输入 App Store 应用 ID' }));
            return;
          }

          const cleanId = appId.replace(/.*\/id(\d+).*/, '$1').replace(/\D/g, '');
          if (!cleanId) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '无法解析应用 ID' }));
            return;
          }

          console.log(`\n📱 正在抓取 App ID: ${cleanId} 的评论...`);

          let allReviews = [];
          for (const c of [country, 'us']) {
            for (let page = 1; page <= 2; page++) {
              try {
                const url = APP_STORE_RSS.replace('COUNTRY', c).replace('PAGE', page).replace('APPID', cleanId);
                console.log(`  抓取: ${c} 区 第${page}页...`);
                const resp = await fetch(url, { headers: { 'Accept': 'application/json' } });
                if (!resp.ok) { console.log(`    -> HTTP ${resp.status}`); continue; }
                const data = await resp.json();
                const entries = data?.feed?.entry || [];
                console.log(`    -> 获取 ${entries.length} 条`);
                if (!entries.length) break;
                const parsed = entries.map(parseReviewEntry).filter(Boolean);
                allReviews.push(...parsed);
              } catch (e) { console.log(`    -> 失败: ${e.message}`); continue; }
            }
            if (allReviews.length >= 30) break;
          }

          reviews = allReviews;
        }

        if (reviews.length === 0) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            error: '这个 App 在商店里但没有评论（或评论太少）。试试换一个更热门的同类 App，或切到「手动粘贴」模式',
            hint: 'no_reviews'
          }));
          return;
        }

        console.log(`📊 共抓取 ${reviews.length} 条评论`);

        const negativeReviews = reviews.filter(r => {
          const text = (r.title + ' ' + r.content).trim();
          return r.rating <= 3 && text.length >= 8 && !isSpam(text);
        });

        const positiveReviews = reviews.filter(r => {
          const text = (r.title + ' ' + r.content).trim();
          return r.rating >= 4 && text.length >= 15 && !isSpam(text);
        }).slice(0, 10);

        console.log(`😣 差评: ${negativeReviews.length} 条，好评参考: ${positiveReviews.length} 条`);

        if (negativeReviews.length < 5) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            warning: true,
            message: `只找到 ${negativeReviews.length} 条差评，数据偏少（共${reviews.length}条评论）。`,
            totalReviews: reviews.length,
            negativeCount: negativeReviews.length,
          }));
          return;
        }

        console.log(`🤖 正在用 ${provider === 'anthropic' ? 'Claude' : 'DeepSeek'} 分析...`);
        const analysis = provider === 'anthropic'
          ? await analyzeWithClaude(negativeReviews, positiveReviews, apiKey)
          : await analyzeWithDeepSeek(negativeReviews, positiveReviews, apiKey);
        console.log(`✅ 分析完成`);

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          totalReviews: reviews.length,
          negativeCount: negativeReviews.length,
          analysis,
        }, null, 2));

      } catch (e) {
        console.error('分析失败:', e.message);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '分析失败：' + e.message }));
      }
    });
    return;
  }

  // Serve static files
  const urlPath = req.url.split('?')[0]; // 去掉 URL 参数
  let filePath = urlPath === '/' ? '/index.html' : urlPath;
  filePath = path.join(__dirname, filePath);

  // Security: prevent directory traversal
  if (!filePath.startsWith(__dirname)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  const extMap = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
  };
  const ext = path.extname(filePath);
  const contentType = extMap[ext] || 'text/plain';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      'Pragma': 'no-cache',
    };
    res.writeHead(200, headers);
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════╗
║  🔍 差评猎手 ReviewHunter - 本地测试  ║
║  http://localhost:${PORT}              ║
║                                      ║
║  支持双 AI 引擎，自动识别 Key 类型：    ║
║  🤖 sk-ant-xxx → Claude             ║
║  🧠 sk-xxx     → DeepSeek           ║
║                                      ║
║  使用方式：                           ║
║  1. 打开浏览器访问上面地址              ║
║  2. 输入 API Key（DeepSeek/Anthropic）║
║  3. 输入 App ID 如 id414478124 (微信) ║
║  4. 点击分析                           ║
║                                      ║
║  推荐测试App:                          ║
║  - id414478124   微信                 ║
║  - id1200878897  网易云音乐            ║
║  - id444934666   QQ邮箱               ║
║  - id835599320   微博                 ║
╚══════════════════════════════════════╝
`);
});
