/** Web search provider backed by Gemini Google Search grounding through the machine's local Vertex identity bridge. */
export function geminiSearchProvider({ endpoint = 'http://127.0.0.1:18198/v1beta', model = 'gemini-3.8-flash', fetcher = fetch } = {}) {
  const base = endpoint.replace(/\/+$/, '')
  return {
    id: 'gemini-search',
    available: () => true,
    async search(request, signal) {
      const query = String(request?.query ?? '').trim()
      if (!query) return { sources: [], truncated: false }
      const response = await fetcher(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: `Perform a web search for the query: ${query}` }] }],
          tools: [{ googleSearch: {} }],
        }),
        signal,
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`Gemini web search failed (HTTP ${response.status})`)
      }
      const data = await response.json()
      const metadata = data?.candidates?.[0]?.groundingMetadata ?? {}
      const chunks = Array.isArray(metadata.groundingChunks) ? metadata.groundingChunks : []
      const supports = Array.isArray(metadata.groundingSupports) ? metadata.groundingSupports : []
      const sources = []
      const seen = new Set()
      for (let i = 0; i < chunks.length; i++) {
        const web = chunks[i]?.web
        if (!web?.uri || seen.has(web.uri)) continue
        seen.add(web.uri)
        const snippet = supports
          .filter(s => Array.isArray(s.groundingChunkIndices) && s.groundingChunkIndices.includes(i))
          .map(s => String(s.segment?.text ?? '').trim()).filter(Boolean).join(' ').slice(0, 1000)
        sources.push({
          url: web.uri,
          ...(web.title ? { title: String(web.title).slice(0, 300) } : {}),
          ...(snippet ? { snippet } : {}),
        })
      }
      return { sources, truncated: false }
    },
  }
}

export function registerGeminiSearch(ctx, options) {
  return ctx.web.registerSearchProvider(geminiSearchProvider(options))
}
