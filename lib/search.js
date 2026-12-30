/**
 * Web search helper.
 *
 * The plugin asks the Harness `web` service (ctx.web.search) instead of calling a
 * search API directly: that way whatever search provider the user configured in
 * DeepSeek Harness is reused, and no extra key is needed.
 *
 * Results are flattened into a compact text block that can be dropped into a
 * prompt: the provider's own summary first, then title / snippet / date lines.
 */

const MAX_CONTENT_CHARS = 1600;
const MAX_SNIPPET_CHARS = 220;
const MAX_TOTAL_CHARS = 2400;

function clip(text, limit) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}…`;
}

/**
 * Run one search and flatten it.
 *
 * @returns {Promise<{ok: boolean, query: string, text: string, count: number, error?: string}>}
 */
export async function searchWeb(web, query, { maxResults = 5, llmProvider = '' } = {}) {
  const asked = String(query ?? '').trim();
  if (!asked) return { ok: false, query: '', text: '', count: 0, error: '没有搜索关键词' };
  if (!web || typeof web.search !== 'function') {
    return { ok: false, query: asked, text: '', count: 0, error: '网络搜索不可用（Harness 没有提供 web 服务）' };
  }
  let result;
  try {
    const request = { query: asked, maxResults };
    if (llmProvider) request.llmProvider = llmProvider;
    result = await web.search(request);
  } catch (error) {
    return { ok: false, query: asked, text: '', count: 0, error: `搜索失败：${error?.message ?? error}` };
  }

  const sources = Array.isArray(result?.sources) ? result.sources : [];
  const lines = [];
  if (result?.content) lines.push(clip(result.content, MAX_CONTENT_CHARS));
  for (const source of sources.slice(0, maxResults)) {
    const bits = [
      clip(source?.title, 80),
      clip(source?.snippet || source?.summary, MAX_SNIPPET_CHARS),
      clip(source?.publishedAt, 32),
    ].filter(Boolean);
    if (bits.length) lines.push(`- ${bits.join('｜')}`);
  }
  const text = clip(lines.join('\n'), MAX_TOTAL_CHARS);
  if (!text) return { ok: false, query: asked, text: '', count: sources.length, error: '搜索没有返回内容' };
  return { ok: true, query: asked, text, count: sources.length };
}
