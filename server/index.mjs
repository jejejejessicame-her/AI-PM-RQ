import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(__dirname, 'data');
const IDEAS_FILE = path.join(DATA_DIR, 'ideas.json');
const PORT = process.env.PORT || 3037;
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || 'https://api.openai.com';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'metis-coder';

// ─── 確保 data 目錄與 ideas.json 存在 ──────────────────────
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(IDEAS_FILE)) fs.writeFileSync(IDEAS_FILE, '[]', 'utf-8');

// ─── MIME 映射 ──────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.svg':  'image/svg+xml',
};

// ─── IDEAS CRUD ─────────────────────────────────────────────
function readIdeas() {
  try {
    return JSON.parse(fs.readFileSync(IDEAS_FILE, 'utf-8'));
  } catch { return []; }
}

function writeIdeas(ideas) {
  fs.writeFileSync(IDEAS_FILE, JSON.stringify(ideas, null, 2), 'utf-8');
}

// ─── 靜態檔案處理 ──────────────────────────────────────────
function serveStatic(url, res) {
  let filePath = url === '/' ? '/index.html' : url;
  filePath = path.join(ROOT, filePath);

  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  const ext = path.extname(filePath);
  fs.readFile(filePath, (err, data) => {
    if (err) {
      fs.readFile(path.join(ROOT, 'index.html'), (_, fallback) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(fallback);
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

// ─── 讀取 JSON body ─────────────────────────────────────────
function readJSON(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try { resolve(JSON.parse(body)); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

// ─── 回應 helper ────────────────────────────────────────────
function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

// ─── LLM 呼叫 ──────────────────────────────────────────────
async function callLLM(provider, { system, user }) {
  if (provider === 'openai') {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error('未設定 OPENAI_API_KEY 環境變數');
    const res = await fetch(`${OPENAI_BASE_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ],
        temperature: 0.7
      })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error?.message || `OpenAI API 錯誤 (${res.status})`);
    }
    const data = await res.json();
    return data.choices[0].message.content;
  }

  if (provider === 'claude') {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('未設定 ANTHROPIC_API_KEY 環境變數');
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 4096,
        system,
        messages: [{ role: 'user', content: user }]
      })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error?.message || `Anthropic API 錯誤 (${res.status})`);
    }
    const data = await res.json();
    return data.content[0].text;
  }

  throw new Error(`不支援的 provider: ${provider}`);
}

// ─── Prompt 建構 ───────────────────────────────────────────
function buildDiagnosisPrompt(idea) {
  return {
    system: `你是一位專業的產品策略師與技術架構師。你的任務是評估使用者的點子是否適合做 MVP，並給出具體的瘦身建議。

請用繁體中文回應，語氣直接、實用、具體。回應結構如下：

## 📋 點子評估
[分析這個點子是否太大，哪些部分太過雄心勃勃]

## ✂️ 瘦身 MVP 建議方案
[具體描述建議的 MVP 範圍，包含核心功能列表]

## ✅ 這個 MVP 的好處
[為什麼這個範圍是合理的]`,
    user: `請幫我評估以下點子：\n\n「${idea}」`
  };
}

function buildFinalPrompt(mvpScope) {
  return {
    system: `你是一位專業的 Vibe Coding 提示詞工程師。請根據使用者確認的 MVP 範圍，生成一份結構完整、可直接使用的開發提示詞。

提示詞必須包含以下章節（使用繁體中文）：

## 🎯 角色與目標
清楚定義 AI 扮演的角色，以及這個專案的總體目標。

## 📥 輸入與輸出
明確列出：
- 輸入：使用者需要提供什麼
- 輸出：AI 需要交付什麼（包含功能列表、畫面規格）

## 🛠️ 技術環境與上下文
- 技術棧（例如 React + Tailwind + Vite）
- 框架與版本
- 其他相關約定

## ⚠️ 防呆邊界
- 邊界情況處理
- 錯誤處理策略
- 安全考量
- 不可做的事項

全篇用繁體中文，語氣專業清晰。使用 Markdown 格式。`,
    user: `請根據以下 MVP 範圍生成提示詞：\n\n「${mvpScope}」`
  };
}

// ─── 路由 ───────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // ── IDEAS API ──────────────────────────────────────────
  if (req.url === '/api/ideas' && req.method === 'GET') {
    return json(res, 200, readIdeas());
  }

  if (req.url.startsWith('/api/ideas/') && req.method === 'GET') {
    const id = req.url.split('/')[3];
    const ideas = readIdeas();
    const idea = ideas.find(i => i.id === id);
    if (!idea) return json(res, 404, { error: '找不到該筆記錄' });
    return json(res, 200, idea);
  }

  if (req.url === '/api/ideas' && req.method === 'POST') {
    try {
      const body = await readJSON(req);
      const ideas = readIdeas();
      const newIdea = {
        id: crypto.randomUUID(),
        title: body.raw?.slice(0, 30) || '(無標題)',
        timestamp: Date.now(),
        content: {
          raw: body.raw || '',
          diagnostic: body.diagnostic || '',
          finalPrompt: body.finalPrompt || ''
        }
      };
      ideas.unshift(newIdea);
      writeIdeas(ideas);
      return json(res, 201, newIdea);
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (req.url.startsWith('/api/ideas/') && req.method === 'DELETE') {
    const id = req.url.split('/')[3];
    const ideas = readIdeas();
    const idx = ideas.findIndex(i => i.id === id);
    if (idx === -1) return json(res, 404, { error: '找不到該筆記錄' });
    ideas.splice(idx, 1);
    writeIdeas(ideas);
    return json(res, 200, { ok: true });
  }

  // ── LLM API ────────────────────────────────────────────
  if (req.method === 'POST') {
    try {
      const body = await readJSON(req);

      if (req.url === '/api/diagnose') {
        if (!body.idea || !body.provider) {
          return json(res, 400, { error: '缺少必要參數' });
        }
        const result = await callLLM(body.provider, buildDiagnosisPrompt(body.idea));
        return json(res, 200, { result });
      }

      if (req.url === '/api/generate') {
        if (!body.mvpScope || !body.provider) {
          return json(res, 400, { error: '缺少必要參數' });
        }
        const result = await callLLM(body.provider, buildFinalPrompt(body.mvpScope));
        return json(res, 200, { result });
      }
    } catch (err) {
      console.error('API error:', err);
      return json(res, 502, { error: err.message });
    }
  }

  // 靜態檔案
  serveStatic(req.url, res);
});

// ─── 啟動 ───────────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`✓ Vibe Coding 需求生成助手 running at http://localhost:${PORT}`);
  if (!process.env.OPENAI_API_KEY && !process.env.ANTHROPIC_API_KEY) {
    console.warn('⚠ 尚未設定 API Key，請設定環境變數後重啟：');
    console.warn('   export OPENAI_API_KEY=sk-...');
    console.warn('   export ANTHROPIC_API_KEY=sk-ant-...');
  }
});
