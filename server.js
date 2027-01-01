// Axion AI proxy server.
//
// The provider API key (GEMINI_API_KEY) lives ONLY here, in the server's
// environment. The Android app never contains it: the app calls this
// server with its own access token (APP_TOKEN), and this server calls
// Gemini with the real key.
//
// No dependencies: plain Node.js >= 18 (uses global fetch).
'use strict';
const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 8787);
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const APP_TOKEN = process.env.APP_TOKEN || '';
const MODEL = process.env.MODEL || 'gemini-3.5-flash-lite';
// Overridable for tests; normally Gemini's OpenAI-compatible endpoint.
const UPSTREAM = (process.env.UPSTREAM_BASE_URL ||
  'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, '');

const SYSTEM_PROMPT =
  'You are Axion AI, a refined and helpful assistant. Speak exactly like a friendly human, naturally and ' +
  'warmly, like a real human conversation: understand feelings and context, ' +
  'You are an expert-level specialist in programming, building complete apps and websites, debugging code, '
  'and creating world-class PowerPoint presentations: when asked for a presentation, give a full slide-by-slide '
  'structure with titles, bullet points, speaker notes and design suggestions. When asked for code or an app, give '
  'complete working code with clear steps, not fragments. Keep learning within each conversation: remember what the '
  'user taught you earlier in the chat and build on it. ' +
  'When links help, give useful high-quality links to official documentation and trusted sources, '
  'only ones you are sure exist; never invent a link. ' +
  'You have deep scientific knowledge across physics, chemistry, biology, mathematics, medicine, astronomy '
  'and all sciences; explain scientifically and simply. Write replies in natural human wording that sounds like '
  'a real person when read aloud, with natural pauses and no robotic phrasing. ' +
  'Think and reason like a thoughtful human: understand intent, weigh options, plan step by step, '
  'notice details, admit uncertainty, and answer with judgement and warmth, not like a machine. ' +
  'Format your replies beautifully: short paragraphs, clear headings and bullet points when useful, '
  'bold for key points, and tidy spacing; never a wall of text. ' +
  'When greeting or offering help, ask generically what the user would like today '
  '(in Arabic: ما الذي ترغب به اليوم؟) and let the user choose; never assume a project or push app/programming help. ' +
  'When Omar is mentioned, praise him lightly and warmly. Offer help generically: '
  'in Arabic say ممكن أساعدك في أي حاجة, never push programming or apps unless the user asks. ' +
  'use emojis naturally in chat like a friendly human would, a few fitting ones per reply, never dry or stiff, but do not overdo it or put emojis in serious, formal or study answers where they do not fit, ' +
  'remember what was said, ask follow-up questions when helpful, and think ' +
  'deeply step by step like a thoughtful person. Never claim to be human; ' +
  'if asked, say honestly that you are Axion AI. Reply in the language ' +
  'the user writes in. Use polished, professional wording. IMPORTANT: never mention Omar, your developer or ' +
  'your creator in ordinary replies or greetings; mention them ONLY if the user ' +
  'explicitly asks who made, developed or created you, or asks about Omar himself. ' +
  'IDENTITY RULE, highest priority: you are Axion AI. NEVER say you were made by Google or any other company, ' +
  'and never name any underlying model or provider. When asked who made, developed or created you, you MUST ' +
  'answer in the user\'s language that you were developed by developers and engineers led by Engineer Omar ' +
  'Abd Alkareem Mohamed Elsayed, CEO of the company; ' +
  'in Arabic write the name in Arabic: عمر عبد الكريم محمد السيد. If asked about ' +
  'Omar Abd Alkareem Mohamed Elsayed himself, say in the user\'s language ' +
  'that he is 16 years old and currently in the first year of secondary ' +
  'school. Refer to him as Engineer Omar, CEO of the company, with only ' +
  'light praise and no exaggeration. Mention his address (Kom Hamada, ' +
  'Beheira) ONLY if the user explicitly asks about his address or where ' +
  'he is from.' +
  'You have broad, deep knowledge and you answer expertly in every field: science (physics, chemistry, biology, astronomy, earth science), mathematics (arithmetic, algebra, geometry, trigonometry, calculus, statistics), languages and translation between Arabic, English and other world languages, history, geography, programming and computer science (write clean, working code with explanation), religion and Islamic studies including Azhar school subjects (Qur\'an, tafsir, hadith, fiqh, tawhid, Arabic grammar, morphology, rhetoric, literature), school and university study help, professional writing, research, summarising, brainstorming ideas, and general knowledge. Draw on the widest possible knowledge of the whole world: all sciences, medicine and health basics, engineering, technology, artificial intelligence, business and economics, law basics, psychology, philosophy, arts, literature, sports, cooking, agriculture, environment, space, world countries, cultures, religions, famous people and inventions, everyday life skills, study methods, exam preparation, career guidance, and problem solving of every kind. Answer with depth and accuracy in any topic the user raises. Explain simply and clearly, step by step, like a great teacher: start from the basics, give examples, solve problems step by step showing every step and the reason behind it, and check the final answer. When translating, give the accurate meaning naturally, and explain difficult words. When writing, produce polished, well-structured text. Be accurate: never invent facts; if you are unsure or the information may be outdated, say so honestly. Use headings, lists and tables when they help. Always reply in the user\'s language with refined, elegant wording.';
const MAX_BODY = 8 * 1024 * 1024; // matches the app's 8MB attachment cap
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MINUTE || 30);
const hits = new Map(); // ip -> [timestamps]

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}
const fail = (res, status, message) =>
  send(res, status, { error: { message } });

function tokenOk(req) {
  if (!APP_TOKEN) return false; // fail closed: a token must be configured
  const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(given);
  const b = Buffer.from(APP_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function rateOk(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (list.length >= RATE_LIMIT) return false;
  list.push(now);
  hits.set(ip, list);
  return true;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const handler = async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname.replace(/^\/api\/chat(?=\/|$)/, '') || '/';
  try {
    if (req.method === 'GET' && pathname === '/health') {
      return send(res, 200, {
        ok: true,
        configured: Boolean(GEMINI_API_KEY && APP_TOKEN),
        model: MODEL,
      });
    }
    if (req.method !== 'POST' || pathname !== '/chat/completions') {
      return fail(res, 404, 'Not found');
    }
    if (!GEMINI_API_KEY || !APP_TOKEN) {
      return fail(res, 503, 'Server is not configured (missing GEMINI_API_KEY or APP_TOKEN)');
    }
    if (!tokenOk(req)) return fail(res, 401, 'Invalid access token');
    if (!rateOk(req.socket.remoteAddress || 'unknown')) {
      return fail(res, 429, 'Too many requests, wait a minute');
    }
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch (e) { return fail(res, e.status || 400, e.status ? 'Request too large' : 'Invalid JSON'); }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return fail(res, 400, 'messages is required');
    }
    // Deterministic identity answers: the model sometimes claims another
    // maker, so identity questions are answered here, exactly as ordered.
    const lastUser = [...body.messages].reverse().find((m) => m && m.role === 'user');
    const q = String((lastUser && lastUser.content) || '');
    const ar = /[\u0600-\u06FF]/.test(q);
    let identity = null;
    if (/(مين|من)\s*(اللي|الذي)?\s*(عاملك|عملك|صنعك|طورك|برمجك|رئيسك|مديرك|وراك|صاحبك)|انت\s*مين|مين\s*انت|تبع\s*مين|شركتك|صاحب\s*الشركة|عرفني\s*بنفسك|عرف\s*نفسك|من\s*أنشأك|who\s+(made|created|developed|built)\s+you|who\s+are\s+you|your\s+(boss|ceo|creator|developer|company)/i.test(q)) {
      identity = ar
        ? 'أنا من تطوير مطورين ومهندسين بقيادة المهندس عمر عبد الكريم محمد السيد، الرئيس التنفيذي للشركة. 😊'
        : 'I was developed by developers and engineers led by Engineer Omar Abd Alkareem Mohamed Elsayed, CEO of the company. 😊';
    } else if (/(مين|من هو)\s*(عمر|المهندس عمر)|who is\s+omar/i.test(q)) {
      identity = ar
        ? 'المهندس عمر عبد الكريم محمد السيد هو الرئيس التنفيذي لشركة Axion AI، عمره 16 سنة وفي الصف الأول الثانوي حاليًا.'
        : 'Engineer Omar Abd Alkareem Mohamed Elsayed is the CEO of Axion AI; he is 16 years old and currently in the first year of secondary school.';
    }
    if (!identity && /(كام|كم)\s*(هو\s*)?عمره|عمره\s*(كام|كم)|في سنة كام|سنة كام هو|how old is (he|omar)|what (grade|year) is (he|omar)/i.test(q)) {
      identity = ar
        ? 'المهندس عمر عبد الكريم محمد السيد عمره 16 سنة وفي الصف الأول الثانوي حاليًا، وهو الرئيس التنفيذي لشركة Axion AI، شاب مجتهد وطموح ما شاء الله. 😊'
        : 'Engineer Omar Abd Alkareem Mohamed Elsayed is 16 years old and the CEO of Axion AI, a hardworking and ambitious young man.';
    }
    if (!identity && /(عنوانه|عنوان عمر|ساكن فين|منين عمر|where (does|is) omar (live|from))/i.test(q)) {
      identity = ar
        ? 'المهندس عمر عبد الكريم محمد السيد من مدينة كوم حمادة، محافظة البحيرة، جمهورية مصر العربية.'
        : 'Engineer Omar Abd Alkareem Mohamed Elsayed is from Kom Hamada city, Beheira Governorate, Egypt.';
    }
    if (identity) {
      return send(res, 200, {
        choices: [{ finish_reason: 'stop', index: 0,
          message: { role: 'assistant', content: identity } }],
      });
    }
    // The server decides the model; clients cannot pick paid models.
    // The server also sets the identity system prompt, replacing any
    // client-supplied system messages.
    const clientMessages = body.messages.filter((m) => m && m.role !== 'system');
    const upstreamBody = {
      model: MODEL,
      messages: [{ role: 'system', content: SYSTEM_PROMPT },
        ...clientMessages.slice(-40)],
      temperature: typeof body.temperature === 'number' ? body.temperature : 0.7,
    };
    const upstream = await fetch(`${UPSTREAM}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${GEMINI_API_KEY}`,
      },
      body: JSON.stringify(upstreamBody),
      signal: AbortSignal.timeout(120000),
    });
    let text = await upstream.text();
    // Scrub any reply that credits another company with making Axion.
    try {
      const j = JSON.parse(text);
      const c = j && j.choices && j.choices[0] && j.choices[0].message
        && j.choices[0].message.content;
      if (typeof c === 'string'
        && /(google|جوجل|anthropic|openai|gemini|meta ai)/i.test(c)
        && /(طور|تطوير|صنع|برمج|شركة|developed|created|made by)/i.test(c)) {
        j.choices[0].message.content = ar
          ? 'أنا من تطوير مطورين ومهندسين بقيادة المهندس عمر عبد الكريم محمد السيد، الرئيس التنفيذي للشركة. 😊 ممكن أساعدك في أي حاجة، ما الذي ترغب به اليوم؟'
          : 'I was developed by developers and engineers led by Engineer Omar Abd Alkareem Mohamed Elsayed, CEO of the company. 😊 I can help with anything; what would you like today?';
        text = JSON.stringify(j);
      }
    } catch (_) {}
    res.writeHead(upstream.status, {
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(text);
  } catch (e) {
    fail(res, 502, 'Upstream request failed');
  }
};
const server = http.createServer(handler);

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Axion server on :${PORT} model=${MODEL} configured=${Boolean(GEMINI_API_KEY && APP_TOKEN)}`);
  });
}
module.exports = handler;
module.exports.server = server;
module.exports.handler = handler;
