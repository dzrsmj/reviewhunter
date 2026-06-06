// Vercel Edge Function — 差评猎手分析引擎
// 三种模式：
//   auto    — 单个App差评分析
//   manual  — 手动粘贴评论分析
//   category — 品类扫描：关键词搜索 → 批量采集 → AI跨App聚合

const ANTHROPIC_API = 'https://api.anthropic.com/v1/messages';
const DEEPSEEK_API = 'https://api.deepseek.com/v1/chat/completions';
const ITUNES_SEARCH = 'https://itunes.apple.com/search';
const APP_STORE_RSS = 'https://itunes.apple.com/COUNTRY/rss/customerreviews/page=PAGE/id=APPID/sortBy=mostRecent/json';

// 自动识别 API Key 类型：sk-ant- → Anthropic, sk- → DeepSeek
function detectProvider(apiKey) {
  if (apiKey.startsWith('sk-ant-')) return 'anthropic';
  return 'deepseek';
}

export default async function handler(req) {
  // CORS
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Api-Key',
      },
    });
  }

  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  const apiKey = req.headers.get('X-Api-Key');
  if (!apiKey) {
    return corsJson({ error: '请提供 API Key（Anthropic 或 DeepSeek）' }, 400);
  }

  const provider = detectProvider(apiKey);

  try {
    const body = await req.json();
    const { appId, country = 'cn', mode = 'auto', manualReviews = '', searchTerm = '', appName = '' } = body;

    // ====== App 名称搜索模式 ======
    if (mode === 'searchApp') {
      if (!appName) return corsJson({ error: '请输入 App 名称' }, 400);
      const results = await searchAppByName(appName, country);
      return corsJson(results);
    }

    // ====== 品类扫描模式 ======
    if (mode === 'category') {
      if (!searchTerm) {
        return corsJson({ error: '请输入搜索关键词' }, 400);
      }
      const categoryResult = await categoryScan(searchTerm, country, apiKey, provider);
      return corsJson(categoryResult, categoryResult.error ? 404 : 200);
    }

    let reviews = [];

    if (mode === 'manual') {
      // 手动粘贴模式：按行分割
      reviews = manualReviews
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 10)
        .map((text, i) => ({ id: i, rating: 2, title: '', content: text, author: '', date: '' }));
    } else {
      // 自动模式：从 App Store RSS 抓取
      if (!appId) {
        return corsJson({ error: '请输入 App Store 应用 ID 或链接' }, 400);
      }

      const cleanId = appId.replace(/.*\/id(\d+).*/, '$1').replace(/\D/g, '');
      if (!cleanId) {
        return corsJson({ error: '无法解析应用 ID，请直接输入数字 ID（如 414478124）' }, 400);
      }

      // 抓取前3页评论（每页50条）
      let allReviews = [];
      for (const c of [country, 'us']) {
        for (let page = 1; page <= 2; page++) {
          try {
            const url = APP_STORE_RSS
              .replace('COUNTRY', c)
              .replace('PAGE', page)
              .replace('APPID', cleanId);
            const resp = await fetch(url, { headers: { 'Accept': 'application/json' } });
            if (!resp.ok) continue;
            const data = await resp.json();
            const entries = data?.feed?.entry || [];
            if (!entries.length) break;
            const parsed = entries.map(parseReviewEntry).filter(Boolean);
            allReviews.push(...parsed);
          } catch (e) {
            // 该页失败则跳过，继续下一页
            continue;
          }
        }
        if (allReviews.length >= 30) break; // 一个地区够30条就不跨区
      }

      reviews = allReviews;
    }

    if (reviews.length === 0) {
      return corsJson({
        error: '这个 App 在 App Store 上没有评论（或评论太少）。试试：\n1. 换一个更热门的同类 App\n2. 切到「手动粘贴」模式，从小红书/知乎/应用商店网页版复制差评贴进来',
        hint: 'no_reviews'
      }, 404);
    }

    // 过滤差评（1-3星）且有文字内容
    const negativeReviews = reviews.filter(r => {
      const text = (r.title + ' ' + r.content).trim();
      return r.rating <= 3 && text.length >= 8 && !isSpam(text);
    });

    // 也保留一些4-5星好评，帮助理解产品优势
    const positiveReviews = reviews.filter(r => {
      const text = (r.title + ' ' + r.content).trim();
      return r.rating >= 4 && text.length >= 15 && !isSpam(text);
    }).slice(0, 10);

    if (negativeReviews.length < 5) {
      return corsJson({
        warning: true,
        message: `只找到 ${negativeReviews.length} 条差评（共抓取 ${reviews.length} 条评论），数据量偏少，分析可能不够准确。`,
        totalReviews: reviews.length,
        negativeCount: negativeReviews.length,
      }, 200);
    }

    // 送 AI 分析（自动识别 Anthropic / DeepSeek）
    const analysis = provider === 'anthropic'
      ? await analyzeWithClaude(negativeReviews, positiveReviews, apiKey)
      : await analyzeWithDeepSeek(negativeReviews, positiveReviews, apiKey);

    return corsJson({
      totalReviews: reviews.length,
      negativeCount: negativeReviews.length,
      analysis,
    });

  } catch (e) {
    return corsJson({ error: '分析失败：' + e.message }, 500);
  }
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
  } catch {
    return null;
  }
}

// 简单过滤垃圾评论（只打分不说话的、纯表情的）
function isSpam(text) {
  if (text.length < 6) return true;
  if (/^(好|差|不错|还行|垃圾|good|bad|nice|ok|great)+$/i.test(text)) return true;
  if (/^[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\s]+$/u.test(text)) return true;
  return false;
}

async function analyzeWithClaude(negativeReviews, positiveReviews, apiKey) {
  const negSamples = negativeReviews.slice(0, 80); // 最多80条送入分析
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

  const resp = await fetch(ANTHROPIC_API, {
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
  });

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.error?.message || `API 返回 ${resp.status}`);
  }

  const data = await resp.json();
  const text = data?.content?.[0]?.text || '';

  // 解析 JSON
  try {
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
  } catch {
    // JSON解析失败，返回原始文本
    return { rawAnalysis: text };
  }

  return { rawAnalysis: text };
}

async function analyzeWithDeepSeek(negativeReviews, positiveReviews, apiKey) {
  const negSamples = negativeReviews.slice(0, 80);
  const reviewTexts = negSamples.map(r =>
    `[${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}] ${r.title} | ${r.content.slice(0, 300)}`
  ).join('\n---\n');

  const posTexts = positiveReviews.slice(0, 5).map(r =>
    `[${'★'.repeat(r.rating)}] ${r.content.slice(0, 150)}`
  ).join('\n');

  const systemPrompt = `你是一个产品机会分析师。分析 App Store 用户差评，找出产品机会。
用中文输出。只输出JSON，不要任何其他文字。`;

  const userPrompt = `## 差评列表（共${negSamples.length}条）
${reviewTexts}

## 少量好评参考
${posTexts || '（无）'}

请输出JSON：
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
  "summary": "3句话总结"
}

规则：
- painPoints 按 severity × frequency 排序，只列前5个
- topOpportunities 只列真正有差异化空间的，最多4个
- 用中文输出
- 只输出JSON，不要任何其他文字`;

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
  // Step 1: iTunes Search 获取Top App列表
  const searchUrl = `${ITUNES_SEARCH}?term=${encodeURIComponent(searchTerm)}&country=${country}&entity=software&limit=30`;
  const searchResp = await fetch(searchUrl);
  if (!searchResp.ok) throw new Error(`iTunes Search 失败: ${searchResp.status}`);
  const searchData = await searchResp.json();
  const apps = (searchData.results || []).filter(a => a.trackId);

  if (apps.length === 0) {
    return { error: `未找到与"${searchTerm}"相关的应用` };
  }

  // Step 2: 并行抓取每个App的评论（第一页），计算基础指标
  const appResults = [];
  const BATCH_SIZE = 5;
  for (let i = 0; i < apps.length; i += BATCH_SIZE) {
    const batch = apps.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(batch.map(app => fetchAppReviews(app)));
    appResults.push(...batchResults);
  }

  // Step 3: 计算机会指数，排序
  const ranked = appResults
    .map(app => ({
      ...app,
      opportunityScore: calcOpportunityScore(app),
    }))
    .filter(a => a.totalReviews >= 10)  // 过滤评论太少的
    .sort((a, b) => b.opportunityScore - a.opportunityScore);

  // Step 4: 聚合Top 15的差评，送AI做跨App分析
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
      categoryInsight = await analyzeCategory(
        searchTerm, topApps, allNegReviews, apiKey, provider
      );
    } catch (e) {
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
  const appId = app.trackId;
  const appName = app.trackName;
  const avgRating = app.averageUserRating || 0;
  const ratingCount = app.userRatingCount || 0;
  const iconUrl = app.artworkUrl100 || '';

  let allReviews = [];
  // 抓取第一页评论（中国区+美国区各一页）
  for (const country of ['cn', 'us']) {
    try {
      const url = APP_STORE_RSS
        .replace('COUNTRY', country)
        .replace('PAGE', '1')
        .replace('APPID', appId);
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

  // 找出最高频的抱怨关键词
  const complaintWords = {};
  negativeReviews.forEach(r => {
    const text = (r.title + ' ' + r.content).toLowerCase();
    ['闪退','崩溃','卡顿','广告','收费','订阅','贵','慢','同步','丢失','闪退','bug','难用','复杂','找不到','删','垃圾'].forEach(w => {
      if (text.includes(w)) complaintWords[w] = (complaintWords[w] || 0) + 1;
    });
  });
  const topComplaint = Object.entries(complaintWords)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([w, c]) => `${w}(${c})`)
    .join(' ');

  return {
    appId,
    appName,
    iconUrl,
    avgRating,
    totalReviews: allReviews.length,
    negativeCount: negativeReviews.length,
    negRate: allReviews.length > 0 ? Math.round(negativeReviews.length / allReviews.length * 100) : 0,
    negativeReviews,
    topComplaint: topComplaint || '无明显抱怨',
  };
}

function calcOpportunityScore(app) {
  // 机会指数 = 差评率(越高越好) × 评论活跃度(越高说明用户越在乎) × 低评分惩罚
  const negRateFactor = app.negRate / 100;          // 0~1
  const volumeFactor = Math.min(app.totalReviews / 100, 1); // 0~1, 100条封顶
  const lowRatingBonus = app.avgRating < 3.5 ? 1.5 : app.avgRating < 4.0 ? 1.0 : 0.5;
  const hasNegatives = app.negativeCount >= 3 ? 1.0 : 0.2;
  return Math.round(negRateFactor * volumeFactor * lowRatingBonus * hasNegatives * 100);
}

async function analyzeCategory(searchTerm, topApps, allNegReviews, apiKey, provider) {
  // 构建每个App的差评摘要
  const appSummaries = topApps.slice(0, 10).map(a =>
    `【${a.appName}】评分${a.avgRating} 评论${a.totalReviews}条 差评率${a.negRate}% ` +
    `主要抱怨: ${a.topComplaint || '无'}`
  ).join('\n');

  // 差评样本（每个App取3条代表性差评）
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
    {
      "painPoint": "全品类共同痛点",
      "affectedAppCount": 12,
      "severity": 4,
      "description": "具体表现"
    }
  ],
  "marketGaps": [
    {
      "gap": "市场空白描述",
      "whyNobodyDoes": "为什么现有产品都没解决",
      "targetUsers": "目标用户画像",
      "suggestedProduct": "建议做什么产品",
      "mvpHint": "MVP最简形态",
      "difficulty": "低/中/高",
      "potentialScore": 5
    }
  ],
  "topPick": {
    "name": "最推荐做的产品",
    "reason": "为什么（2句话）"
  },
  "verdict": "这个品类值不值得做？一句话"
}

规则：
- commonPainPoints 只列出跨多个App反复出现的，最多4个
- marketGaps 只列真正有机会的空白，最多3个
- potentialScore 1-5分，5=强烈建议做
- 用中文`;

  if (provider === 'anthropic') {
    return await callAnthropic(systemPrompt, userPrompt, apiKey);
  } else {
    return await callDeepSeek(systemPrompt, userPrompt, apiKey);
  }
}

// 通用 AI 调用（品类分析专用）
async function callAnthropic(systemPrompt, userPrompt, apiKey) {
  const resp = await fetch(ANTHROPIC_API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 4096,
      messages: [{ role: 'user', content: systemPrompt + '\n\n' + userPrompt }],
    }),
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.error?.message || `API ${resp.status}`);
  }
  const data = await resp.json();
  const text = data?.content?.[0]?.text || '';
  try { const m = text.match(/\{[\s\S]*\}/); if (m) return JSON.parse(m[0]); } catch {}
  return { rawAnalysis: text };
}

async function callDeepSeek(systemPrompt, userPrompt, apiKey) {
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
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.error?.message || `API ${resp.status}`);
  }
  const data = await resp.json();
  const text = data?.choices?.[0]?.message?.content || '';
  try { const m = text.match(/\{[\s\S]*\}/); if (m) return JSON.parse(m[0]); } catch {}
  return { rawAnalysis: text };
}

function corsJson(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

export const config = { runtime: 'edge' };
