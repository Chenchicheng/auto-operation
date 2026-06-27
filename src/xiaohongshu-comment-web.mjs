import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';
import { chromium } from 'playwright';

const port = Number(process.env.XHS_COMMENT_WEB_PORT || 8787);
const userDataDir = process.env.XHS_USER_DATA_DIR || '/private/tmp/xiaohongshu-playwright-profile';
const statePath = process.env.XHS_COMMENT_STATE || 'tmp/xhs-comment-assistant/state.json';
const configPath = process.env.XHS_COMMENT_WEB_CONFIG || 'tmp/xhs-comment-assistant/web-config.json';

const runtime = {
  running: false,
  logs: [],
  settings: {
    apiKey: '',
    baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    model: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
    keywords: '一人食 晚餐,快手晚餐,减脂餐,上班族带饭,晚餐吃什么,菜谱收藏',
    source: 'home_only',
    homeRefreshes: 4,
    scrolls: 5,
    limit: 20,
    minScore: 8,
    maxPerHour: 10,
    useAi: true,
  },
};

const positiveTerms = ['一人食', '快手', '晚餐', '减脂', '低卡', '带饭', '便当', '备餐', '食谱', '菜谱', '家常', '收藏', '不知道吃什么', '一周', '懒人', '下饭', '省事', '简单', '厨房小白'];
const foodTerms = ['鸡胸肉', '鸡腿', '牛肉', '猪肉', '虾', '鱼', '鸡蛋', '豆腐', '番茄', '土豆', '西兰花', '包菜', '白菜', '黄瓜', '蘑菇', '米饭', '面', '粥', '汤', '早餐', '午餐', '晚餐', '炒', '煎', '焖', '拌', '蒸', '烤'];
const negativeTerms = ['团购', '直播', '抽奖', '探店', '穿搭', '美甲', '医美', '装修', '壁纸', '旅游', '房产', '招聘', '私信', '引流', '橱窗', '下单'];
const promoTerms = ['下载', '搜索', '私信', '主页', '链接', 'app', 'APP', '极简食谱', '免费', '领取', '安装', '关注我', '看我主页', '点我主页', '戳链接'];

function log(message) {
  const item = { at: new Date().toISOString(), message };
  runtime.logs.unshift(item);
  runtime.logs = runtime.logs.slice(0, 160);
  console.log(`[auto-operation] ${message}`);
}

function cleanText(value) {
  return String(value || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function noteIdFromUrl(url) {
  return String(url || '').match(/\/explore\/([a-f0-9]{24})/i)?.[1] || '';
}

function parseCount(value) {
  const raw = String(value || '').replace(/\d{4}-\d{2}-\d{2}/g, ' ').replace(/\b\d{2}-\d{2}\b/g, ' ').replace(/\b\d{4}\b/g, ' ');
  const matches = Array.from(raw.matchAll(/(?<!\d)(\d+(?:\.\d+)?)(万)?(?!\d)/g));
  const match = matches[matches.length - 1];
  if (!match) return 0;
  return Math.round(Number(match[1]) * (match[2] ? 10000 : 1));
}

function scoreLead(text, sourceName) {
  const source = `${sourceName || ''} ${text}`;
  let score = 0;
  for (const term of positiveTerms) if (source.includes(term)) score += term.length >= 4 ? 2 : 1;
  for (const term of foodTerms) if (source.includes(term)) score += 1;
  for (const term of negativeTerms) if (source.includes(term)) score -= 4;
  if (/收藏|存起来|码住|不知道吃什么|吃什么|一周/.test(source)) score += 4;
  if (/教程|做法|食材|步骤|空气炸锅|电饭煲/.test(source)) score += 2;
  if (/广告|福利|下单|购买|链接|橱窗/.test(source)) score -= 4;
  return score;
}

function matchedTerms(source, terms, limit = 3) {
  const found = [];
  for (const term of terms) {
    if (source.includes(term) && !found.includes(term)) found.push(term);
    if (found.length >= limit) break;
  }
  return found;
}

function extractDishName(source) {
  const clean = cleanText(source).replace(/#\S+/g, ' ').replace(/赞|收藏|评论|分享|关注/g, ' ').replace(/\d+(?:\.\d+)?万?/g, ' ');
  const foodPattern = foodTerms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const match = clean.match(new RegExp(`[^，。！？!?#\\s]{0,8}(?:${foodPattern})[^，。！？!?#\\s]{0,10}`));
  if (!match) return '';
  return match[0].replace(/^(这个|这道|今天|分享|真的|巨好吃|好吃到|谁懂啊?)/, '').replace(/(教程|做法|食谱|合集|分享|真的|巨香|巨好吃).*$/, '').trim().slice(0, 14);
}

function sanitizeDraft(value) {
  let draft = cleanText(value).replace(/[~～]{2,}/g, '～').trim();
  for (const term of promoTerms) {
    if (draft.includes(term)) draft = draft.replaceAll(term, '');
  }
  return draft.replace(/[，。,.、\s]+$/, '。').slice(0, 120) || '这个做法挺适合日常真的做起来，步骤不复杂，食材也比较好买。';
}

function buildFallbackDraft(text, detail = {}) {
  const source = cleanText([detail.title, detail.desc, detail.bodyText, text].filter(Boolean).join(' '));
  const ingredients = matchedTerms(source, foodTerms, 4);
  const dish = extractDishName(source);
  let draft;

  if (/空气炸锅|烤箱/.test(source) && ingredients.length) {
    draft = `${dish || ingredients[0]}这种做法很适合工作日，提前腌一下会更省事，出锅再配点蔬菜就很完整。`;
  } else if (/电饭煲|焖饭|一锅出/.test(source)) {
    draft = `${dish || '一锅出'}适合懒得洗很多锅的时候，主食和菜一起解决，晚餐压力会小很多。`;
  } else if (/收藏|存起来|码住|不知道吃什么|吃什么|一周/.test(source)) {
    draft = ingredients.length >= 2 ? `${ingredients[0]}和${ingredients[1]}这个组合挺适合排进一周菜单，照着换调味就不容易腻。` : '这种清单最实用的是减少每天想吃什么的纠结，按蛋白质、蔬菜、主食拆开排会更好执行。';
  } else if (/一人食|独居|单人/.test(source)) {
    draft = dish ? `${dish}很适合一人食，量不用做太大，剩下的食材第二天还能换个调味继续用。` : '一人食最难的是买菜别浪费，这种思路可以把同一批食材拆成两三顿来吃。';
  } else if (/减脂|低卡|高蛋白|干净饮食/.test(source)) {
    draft = ingredients.length ? `${ingredients[0]}放在减脂餐里很稳，再补一点蔬菜和主食，饱腹感会比只吃草好很多。` : '减脂餐能长期吃下去最关键，还是要有蛋白质、蔬菜和一点主食，不然很容易坚持不住。';
  } else if (/带饭|便当|备餐/.test(source)) {
    draft = dish ? `${dish}带饭应该也不错，复热前把酱汁和主食分开会更稳，不容易出水。` : '带饭菜最怕复热后口感变差，这类做法如果少放汤汁，第二天会更友好。';
  } else if (ingredients.length >= 2) {
    draft = `${ingredients[0]}和${ingredients[1]}这个搭配很日常，感觉适合做成工作日晚餐，简单调味就够了。`;
  } else {
    draft = '这个做饭思路挺实用的，不是复杂大菜，但很适合日常真的做起来。';
  }
  return sanitizeDraft(draft);
}

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function getState() {
  return readJson(statePath, { version: 1, updatedAt: new Date().toISOString(), leads: [], activityLog: [] });
}

async function saveState(state) {
  state.updatedAt = new Date().toISOString();
  await writeJson(statePath, state);
}

function mergeLeads(state, freshLeads) {
  const byId = new Map(state.leads.map((lead) => [lead.noteId, lead]));
  for (const lead of freshLeads) {
    const existing = byId.get(lead.noteId);
    byId.set(lead.noteId, existing ? { ...existing, ...lead, status: existing.status || lead.status, firstSeenAt: existing.firstSeenAt || lead.firstSeenAt } : lead);
  }
  state.leads = Array.from(byId.values()).sort((a, b) => ((b.score || 0) - (a.score || 0)) || ((b.likeCount || 0) - (a.likeCount || 0)));
  return state;
}

async function launchXhs() {
  return chromium.launchPersistentContext(userDataDir, {
    headless: false,
    viewport: { width: 1280, height: 900 },
    locale: 'zh-CN',
    args: ['--disable-gpu'],
  });
}

async function collectVisibleCards(page, settings, sourceLabel) {
  const cards = [];
  const seen = new Set();
  for (let scroll = 0; scroll < settings.scrolls && cards.length < settings.limit; scroll += 1) {
    const batch = await page.evaluate(() => {
      const out = [];
      for (const link of Array.from(document.querySelectorAll('a[href*="/explore/"]'))) {
        let node = link;
        for (let depth = 0; depth < 8 && node; depth += 1) {
          const rect = node.getBoundingClientRect();
          const text = node.textContent?.replace(/\s+/g, ' ').trim() || '';
          const image = node.querySelector('img')?.src || '';
          if (rect.width > 120 && rect.height > 120 && text.length > 8) {
            out.push({ href: link.href, text: text.slice(0, 340), image });
            break;
          }
          node = node.parentElement;
        }
      }
      return out;
    });

    for (const card of batch) {
      const noteId = noteIdFromUrl(card.href);
      if (!noteId || seen.has(noteId)) continue;
      seen.add(noteId);
      const score = scoreLead(card.text, sourceLabel);
      if (score < settings.minScore) continue;
      cards.push({
        noteId,
        url: `https://www.xiaohongshu.com/explore/${noteId}`,
        query: sourceLabel,
        score,
        likeCount: parseCount(card.text),
        text: cleanText(card.text),
        image: card.image || undefined,
        draft: buildFallbackDraft(card.text),
        status: 'new',
        firstSeenAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      });
      if (cards.length >= settings.limit) break;
    }
    await page.mouse.wheel(0, 1000);
    await page.waitForTimeout(900);
  }
  return cards;
}

async function collectHomeCards(page, settings) {
  const cards = [];
  const seen = new Set();
  for (let attempt = 0; attempt <= settings.homeRefreshes && cards.length < settings.limit; attempt += 1) {
    if (attempt === 0) {
      log('打开首页推荐');
      await page.goto('https://www.xiaohongshu.com/explore', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((error) => log(`首页打开失败：${String(error)}`));
    } else {
      log(`首页候选不足，刷新 ${attempt}/${settings.homeRefreshes}`);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch((error) => log(`首页刷新失败：${String(error)}`));
    }
    await page.waitForTimeout(5000);
    const batch = await collectVisibleCards(page, settings, '首页推荐');
    let added = 0;
    for (const card of batch) {
      if (seen.has(card.noteId)) continue;
      seen.add(card.noteId);
      cards.push(card);
      added += 1;
      if (cards.length >= settings.limit) break;
    }
    log(`首页本轮新增 ${added}，累计 ${cards.length}`);
  }
  return cards;
}

async function collectSearchCards(page, settings) {
  const fresh = [];
  const keywords = String(settings.keywords || '').split(',').map((item) => cleanText(item)).filter(Boolean);
  for (const keyword of keywords) {
    if (fresh.length >= settings.limit) break;
    log(`搜索关键词：${keyword}`);
    await page.goto(`https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(keyword)}`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((error) => log(`搜索打开失败：${String(error)}`));
    await page.waitForTimeout(4500);
    fresh.push(...await collectVisibleCards(page, settings, keyword));
  }
  return fresh.slice(0, settings.limit);
}

async function readNoteDetail(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((error) => log(`详情页打开失败：${String(error)}`));
  await page.waitForTimeout(3200);
  return page.evaluate(() => {
    const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const title = clean(document.querySelector('#detail-title')?.textContent) || clean(document.querySelector('[class*="title"]')?.textContent) || clean(document.title);
    const desc = clean(document.querySelector('#detail-desc')?.textContent) || clean(document.querySelector('[class*="desc"]')?.textContent) || '';
    const bodyText = clean(document.body.innerText).slice(0, 1800);
    return { title, desc, bodyText };
  }).catch(() => ({ title: '', desc: '', bodyText: '' }));
}

async function generateAiDraft(lead, settings) {
  if (!settings.useAi || !settings.apiKey) return buildFallbackDraft(lead.text, lead.detail);
  const endpoint = `${String(settings.baseUrl || '').replace(/\/+$/, '')}/chat/completions`;
  const source = cleanText([`标题：${lead.detail?.title || ''}`, `正文：${lead.detail?.desc || lead.detail?.bodyText || lead.text || ''}`, `首页卡片：${lead.text || ''}`].join('\n')).slice(0, 2200);
  const payload = {
    model: settings.model || 'gpt-4.1-mini',
    temperature: 0.7,
    messages: [
      { role: 'system', content: '你是小红书美食内容评论助手。只生成一条自然中文评论，像真实用户认真看过帖子后的反馈。不要硬广，不要提 App、工具、AI、下载、链接、私信、主页、关注。评论应贴合帖子里的食材、做法、场景或痛点，45 到 90 个中文字符。只返回 JSON：{"comment":"..."}' },
      { role: 'user', content: source },
    ],
  };

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.apiKey}` },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const json = await res.json();
    const raw = json.choices?.[0]?.message?.content || '';
    const parsed = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] || raw);
    return sanitizeDraft(parsed.comment);
  } catch (error) {
    log(`AI 生成失败，使用本地规则：${String(error).slice(0, 180)}`);
    return buildFallbackDraft(lead.text, lead.detail);
  }
}

async function enrichAndDraft(page, leads, settings) {
  const targets = leads.slice(0, settings.limit);
  for (const [index, lead] of targets.entries()) {
    log(`读取详情 ${index + 1}/${targets.length}`);
    const detail = await readNoteDetail(page, lead.url);
    const detailText = cleanText([detail.title, detail.desc, detail.bodyText].join(' '));
    if (detailText && !/登录后|验证码|安全验证/.test(detailText)) {
      lead.detail = detail;
      lead.text = cleanText([detail.title, detail.desc].filter(Boolean).join(' ')) || lead.text;
      lead.score = Math.max(lead.score || 0, scoreLead(detailText, lead.query || '首页推荐'));
    }
    lead.draft = await generateAiDraft(lead, settings);
    lead.lastSeenAt = new Date().toISOString();
  }
  return targets;
}

function recentActionCount(state, maxPerHour) {
  const since = Date.now() - 60 * 60 * 1000;
  return state.activityLog.filter((item) => ['drafted', 'manual_sent'].includes(item.action) && Date.parse(item.at) >= since).length;
}

async function fillCommentDraft(page, draft) {
  const selectors = ['textarea[placeholder*="评论"]', 'input[placeholder*="评论"]', '[contenteditable="true"]', '[class*="comment"] textarea', '[class*="comment"] input'];
  for (const selector of selectors) {
    const target = page.locator(selector).first();
    if (!(await target.count().catch(() => 0))) continue;
    await target.click({ timeout: 5000 }).catch(() => {});
    await target.fill(draft, { timeout: 5000 }).catch(async () => page.keyboard.type(draft, { delay: 20 }));
    return true;
  }
  for (const text of ['说点什么', '评论', '我来说两句']) {
    const target = page.getByText(text, { exact: false }).first();
    if (!(await target.count().catch(() => 0))) continue;
    await target.click({ timeout: 5000 }).catch(() => {});
    await page.keyboard.type(draft, { delay: 20 }).catch(() => {});
    return true;
  }
  return false;
}

async function runDiscover(settings) {
  if (runtime.running) throw new Error('已有任务正在运行');
  runtime.running = true;
  try {
    await saveConfig(settings);
    const state = await getState();
    const context = await launchXhs();
    const page = context.pages()[0] || await context.newPage();
    const fresh = [];
    try {
      if (settings.source !== 'search_only') fresh.push(...await collectHomeCards(page, settings));
      if (settings.source !== 'home_only' && fresh.length < settings.limit) fresh.push(...await collectSearchCards(page, settings));
      await enrichAndDraft(page, fresh, settings);
    } finally {
      await context.close();
    }
    mergeLeads(state, fresh.slice(0, settings.limit));
    await saveState(state);
    log(`完成：候选 ${state.leads.length} 条`);
  } finally {
    runtime.running = false;
  }
}

async function regenerateDraft(noteId, settings) {
  const state = await getState();
  const lead = state.leads.find((item) => item.noteId === noteId);
  if (!lead) throw new Error('候选不存在');
  const context = await launchXhs();
  const page = context.pages()[0] || await context.newPage();
  try {
    lead.detail = await readNoteDetail(page, lead.url);
    lead.draft = await generateAiDraft(lead, settings);
    lead.status = lead.status === 'skipped' ? 'new' : lead.status;
    lead.lastSeenAt = new Date().toISOString();
  } finally {
    await context.close();
  }
  await saveState(state);
  return lead;
}

async function openAndFill(noteId, settings) {
  const state = await getState();
  const lead = state.leads.find((item) => item.noteId === noteId);
  if (!lead) throw new Error('候选不存在');
  if (recentActionCount(state, settings.maxPerHour) >= settings.maxPerHour) throw new Error(`最近一小时已达到 ${settings.maxPerHour} 条上限`);
  const context = await launchXhs();
  const page = context.pages()[0] || await context.newPage();
  await page.goto(lead.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((error) => log(`打开候选失败：${String(error)}`));
  await page.waitForTimeout(4000);
  const filled = await fillCommentDraft(page, lead.draft);
  lead.status = filled ? 'drafted' : 'needs_manual_input';
  state.activityLog.push({ at: new Date().toISOString(), noteId, action: lead.status });
  await saveState(state);
  return { filled };
}

async function saveConfig(settings) {
  runtime.settings = { ...runtime.settings, ...settings, apiKey: settings.apiKey || runtime.settings.apiKey };
  await writeJson(configPath, { ...runtime.settings, apiKey: '' });
}

async function loadConfig() {
  runtime.settings = { ...runtime.settings, ...await readJson(configPath, {}), apiKey: runtime.settings.apiKey };
}

function publicSettings() {
  const { apiKey, ...rest } = runtime.settings;
  return { ...rest, hasApiKey: Boolean(apiKey) };
}

function normalizeSettings(input) {
  const merged = { ...runtime.settings, ...(input || {}) };
  return {
    ...merged,
    apiKey: cleanText(merged.apiKey || runtime.settings.apiKey),
    baseUrl: cleanText(merged.baseUrl || 'https://api.openai.com/v1'),
    model: cleanText(merged.model || 'gpt-4.1-mini'),
    keywords: cleanText(merged.keywords || ''),
    source: ['home_only', 'home_first', 'search_only'].includes(merged.source) ? merged.source : 'home_only',
    homeRefreshes: Math.max(0, Math.min(12, Number(merged.homeRefreshes || 0))),
    scrolls: Math.max(1, Math.min(12, Number(merged.scrolls || 5))),
    limit: Math.max(1, Math.min(60, Number(merged.limit || 20))),
    minScore: Math.max(0, Math.min(30, Number(merged.minScore || 8))),
    maxPerHour: Math.max(1, Math.min(10, Number(merged.maxPerHour || 10))),
    useAi: merged.useAi !== false,
  };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function send(res, status, value, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
}

async function handleApi(req, res, url) {
  try {
    if (req.method === 'GET' && url.pathname === '/api/state') {
      send(res, 200, { state: await getState(), settings: publicSettings(), running: runtime.running, logs: runtime.logs });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      await saveConfig(normalizeSettings(await readBody(req)));
      send(res, 200, { settings: publicSettings() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/discover') {
      runDiscover(normalizeSettings(await readBody(req))).catch((error) => {
        runtime.running = false;
        log(`任务失败：${String(error)}`);
      });
      send(res, 202, { ok: true });
      return;
    }
    const regenerateMatch = url.pathname.match(/^\/api\/leads\/([a-f0-9]{24})\/regenerate$/);
    if (req.method === 'POST' && regenerateMatch) {
      send(res, 200, { lead: await regenerateDraft(regenerateMatch[1], normalizeSettings(await readBody(req))) });
      return;
    }
    const fillMatch = url.pathname.match(/^\/api\/leads\/([a-f0-9]{24})\/fill$/);
    if (req.method === 'POST' && fillMatch) {
      send(res, 200, await openAndFill(fillMatch[1], normalizeSettings(await readBody(req))));
      return;
    }
    const statusMatch = url.pathname.match(/^\/api\/leads\/([a-f0-9]{24})\/status$/);
    if (req.method === 'POST' && statusMatch) {
      const body = await readBody(req);
      const state = await getState();
      const lead = state.leads.find((item) => item.noteId === statusMatch[1]);
      if (!lead) throw new Error('候选不存在');
      lead.status = cleanText(body.status || lead.status);
      if (lead.status === 'manual_sent') {
        lead.commentedAt = new Date().toISOString();
        state.activityLog.push({ at: lead.commentedAt, noteId: lead.noteId, action: 'manual_sent' });
      }
      await saveState(state);
      send(res, 200, { lead });
      return;
    }
    send(res, 404, { error: 'Not found' });
  } catch (error) {
    send(res, 500, { error: String(error?.message || error) });
  }
}

const html = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>小红书评论控制台</title>
  <style>
    :root { color-scheme: light; --bg:#f7f5f1; --panel:#fff; --text:#20201d; --muted:#706f69; --line:#ded8cc; --accent:#227a68; --accent-strong:#165c4e; --soft:#edf5f1; --shadow:0 8px 24px rgba(28,31,28,.08); font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
    *{box-sizing:border-box} body{margin:0;color:var(--text);background:var(--bg)} main{display:grid;grid-template-columns:340px minmax(0,1fr);min-height:100vh} aside{border-right:1px solid var(--line);background:#fbfaf7;padding:22px;position:sticky;top:0;height:100vh;overflow:auto} section{padding:22px;min-width:0} h1{font-size:22px;margin:0 0 18px;letter-spacing:0} h2{font-size:15px;margin:22px 0 10px} label{display:block;font-size:12px;color:var(--muted);margin:12px 0 6px} input,select,textarea{width:100%;border:1px solid var(--line);border-radius:8px;padding:10px 11px;background:#fff;color:var(--text);font:inherit;outline:none} textarea{min-height:72px;resize:vertical} input:focus,select:focus,textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(34,122,104,.12)} .row{display:grid;grid-template-columns:1fr 1fr;gap:10px}.toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:16px;flex-wrap:wrap}.actions{display:flex;gap:8px;flex-wrap:wrap}button{border:1px solid var(--line);border-radius:8px;padding:9px 12px;background:#fff;color:var(--text);font:inherit;cursor:pointer;min-height:38px}button.primary{background:var(--accent);color:#fff;border-color:var(--accent)}button:disabled{opacity:.55;cursor:not-allowed}.pill{display:inline-flex;align-items:center;border-radius:999px;padding:4px 9px;background:var(--soft);color:var(--accent-strong);font-size:12px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:14px}article{background:var(--panel);border:1px solid var(--line);border-radius:8px;box-shadow:var(--shadow);padding:14px;display:grid;gap:10px}.meta{display:flex;gap:8px;flex-wrap:wrap;align-items:center;color:var(--muted);font-size:12px}.title{font-size:14px;line-height:1.45;max-height:4.2em;overflow:hidden}.draft{background:#f6faf8;border:1px solid #cfe3dc;border-radius:8px;padding:10px;line-height:1.5}.card-actions{display:flex;gap:8px;flex-wrap:wrap}.logs{margin-top:16px;padding:12px;background:#252720;color:#eeeee8;border-radius:8px;max-height:190px;overflow:auto;font:12px ui-monospace,SFMono-Regular,Menlo,monospace}.log-line{margin-bottom:6px}.empty{padding:36px;border:1px dashed var(--line);border-radius:8px;background:rgba(255,255,255,.55);color:var(--muted)}.small{color:var(--muted);font-size:12px;line-height:1.5}a{color:var(--accent-strong);text-decoration:none}@media(max-width:860px){main{grid-template-columns:1fr}aside{position:static;height:auto;border-right:0;border-bottom:1px solid var(--line)}.grid{grid-template-columns:1fr}}
  </style>
</head>
<body>
  <main>
    <aside>
      <h1>小红书评论控制台</h1>
      <label>AI Key</label><input id="apiKey" type="password" autocomplete="off" placeholder="sk-..." />
      <label>API Base URL</label><input id="baseUrl" value="https://api.openai.com/v1" />
      <label>Model</label><input id="model" value="gpt-4.1-mini" />
      <label>抓取来源</label><select id="source"><option value="home_only">只抓首页推荐</option><option value="home_first">首页优先，不够再搜索</option><option value="search_only">只按关键词搜索</option></select>
      <label>关键词兜底</label><textarea id="keywords">一人食 晚餐,快手晚餐,减脂餐,上班族带饭,晚餐吃什么,菜谱收藏</textarea>
      <div class="row"><div><label>候选数</label><input id="limit" type="number" min="1" max="60" value="20" /></div><div><label>每小时上限</label><input id="maxPerHour" type="number" min="1" max="10" value="10" /></div></div>
      <div class="row"><div><label>首页刷新</label><input id="homeRefreshes" type="number" min="0" max="12" value="4" /></div><div><label>滚动轮数</label><input id="scrolls" type="number" min="1" max="12" value="5" /></div></div>
      <div class="row"><div><label>最低分</label><input id="minScore" type="number" min="0" max="30" value="8" /></div><div><label>AI 草稿</label><select id="useAi"><option value="true">开启</option><option value="false">关闭</option></select></div></div>
      <h2>操作</h2>
      <div class="actions"><button class="primary" id="discoverBtn">抓首页并生成</button><button id="saveBtn">保存设置</button><button id="refreshBtn">刷新列表</button></div>
      <p class="small">评论会先生成草稿并由你确认；填入评论框后仍需要你手动点击发送。</p>
      <div class="logs" id="logs"></div>
    </aside>
    <section>
      <div class="toolbar"><div><span class="pill" id="running">空闲</span> <span class="pill" id="count">0 条候选</span></div><div class="actions"><button id="showAll">全部</button><button id="showNew">未处理</button><button id="showSent">已发送</button></div></div>
      <div id="list" class="grid"></div>
    </section>
  </main>
  <script>
    const $ = (id) => document.getElementById(id);
    let filter = 'all';
    let state = { leads: [] };
    function settings(){return{apiKey:$('apiKey').value.trim(),baseUrl:$('baseUrl').value.trim(),model:$('model').value.trim(),source:$('source').value,keywords:$('keywords').value.trim(),limit:Number($('limit').value),maxPerHour:Number($('maxPerHour').value),homeRefreshes:Number($('homeRefreshes').value),scrolls:Number($('scrolls').value),minScore:Number($('minScore').value),useAi:$('useAi').value==='true'};}
    function applySettings(data){const s=data.settings||{};for(const key of ['baseUrl','model','source','keywords','limit','maxPerHour','homeRefreshes','scrolls','minScore']){if($(key)&&s[key]!==undefined)$(key).value=s[key];}if(s.useAi!==undefined)$('useAi').value=String(s.useAi);if(localStorage.xhsAiKey)$('apiKey').value=localStorage.xhsAiKey;}
    async function api(path,options={}){const res=await fetch(path,{...options,headers:{'Content-Type':'application/json',...(options.headers||{})}});const data=await res.json();if(!res.ok)throw new Error(data.error||'request failed');return data;}
    async function load(){const data=await api('/api/state');state=data.state||{leads:[]};applySettings(data);$('running').textContent=data.running?'运行中':'空闲';$('count').textContent=state.leads.length+' 条候选';$('discoverBtn').disabled=data.running;renderLogs(data.logs||[]);renderList();}
    function renderLogs(logs){$('logs').innerHTML=logs.slice(0,30).map((item)=>'<div class="log-line">'+new Date(item.at).toLocaleTimeString()+' '+escapeHtml(item.message)+'</div>').join('')||'<div class="log-line">暂无日志</div>';}
    function escapeHtml(value){return String(value||'').replace(/[&<>"']/g,(char)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));}
    function visibleLeads(){let leads=[...(state.leads||[])];if(filter==='new')leads=leads.filter((lead)=>!['manual_sent','skipped'].includes(lead.status));if(filter==='sent')leads=leads.filter((lead)=>lead.status==='manual_sent');return leads;}
    function renderList(){const leads=visibleLeads();if(!leads.length){$('list').innerHTML='<div class="empty">还没有候选。先登录小红书网页端，再点击左侧“抓首页并生成”。</div>';return;}$('list').innerHTML=leads.map((lead)=>'<article><div class="meta"><span>score '+(lead.score||0)+'</span><span>'+escapeHtml(lead.query||lead.source||'')+'</span><span>'+escapeHtml(lead.status||'new')+'</span><span>'+(lead.likeCount||0)+' 赞估算</span></div><div class="title">'+escapeHtml(lead.text||'')+'</div><div class="draft">'+escapeHtml(lead.draft||'')+'</div><div class="card-actions"><button data-action="copy" data-id="'+lead.noteId+'">复制草稿</button><button data-action="regen" data-id="'+lead.noteId+'">重新生成</button><button data-action="fill" data-id="'+lead.noteId+'">打开并填入</button><button data-action="sent" data-id="'+lead.noteId+'">标记已发</button><button data-action="skip" data-id="'+lead.noteId+'">跳过</button><a href="'+lead.url+'" target="_blank">打开链接</a></div></article>').join('');}
    async function saveSettings(){const s=settings();localStorage.xhsAiKey=s.apiKey;await api('/api/settings',{method:'POST',body:JSON.stringify(s)});await load();}
    async function discover(){const s=settings();localStorage.xhsAiKey=s.apiKey;await api('/api/discover',{method:'POST',body:JSON.stringify(s)});await load();}
    async function regen(noteId){await api('/api/leads/'+noteId+'/regenerate',{method:'POST',body:JSON.stringify(settings())});await load();}
    async function fill(noteId){await api('/api/leads/'+noteId+'/fill',{method:'POST',body:JSON.stringify(settings())});await load();}
    async function setStatus(noteId,status){await api('/api/leads/'+noteId+'/status',{method:'POST',body:JSON.stringify({status})});await load();}
    function copyDraft(noteId){const lead=(state.leads||[]).find((item)=>item.noteId===noteId);navigator.clipboard.writeText(lead?.draft||'');}
    $('discoverBtn').onclick=()=>discover().catch((error)=>alert(error.message));$('saveBtn').onclick=()=>saveSettings().catch((error)=>alert(error.message));$('refreshBtn').onclick=()=>load().catch((error)=>alert(error.message));$('showAll').onclick=()=>{filter='all';renderList();};$('showNew').onclick=()=>{filter='new';renderList();};$('showSent').onclick=()=>{filter='sent';renderList();};$('list').onclick=(event)=>{const button=event.target.closest('button[data-action]');if(!button)return;const id=button.dataset.id;const action=button.dataset.action;if(action==='copy')copyDraft(id);if(action==='regen')regen(id).catch((error)=>alert(error.message));if(action==='fill')fill(id).catch((error)=>alert(error.message));if(action==='sent')setStatus(id,'manual_sent').catch((error)=>alert(error.message));if(action==='skip')setStatus(id,'skipped').catch((error)=>alert(error.message));};setInterval(load,3500);load().catch((error)=>alert(error.message));
  </script>
</body>
</html>`;

await loadConfig();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${port}`);
  if (url.pathname.startsWith('/api/')) {
    await handleApi(req, res, url);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/') {
    send(res, 200, html, 'text/html; charset=utf-8');
    return;
  }
  send(res, 404, 'Not found', 'text/plain; charset=utf-8');
});

server.listen(port, '127.0.0.1', () => {
  log(`Web 控制台已启动：http://localhost:${port}`);
});
