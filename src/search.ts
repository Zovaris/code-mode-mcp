// list_issues, listIssues and "ListIssue" are the same words: servers rename tools and models guess the style.
export const words = (s: string) =>
  s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => w.replace(/s$/, ""));

// The first field is the name.
export type Doc = { text: string; short?: string; fields: [text: string, weight: number][] };

// The best match whole, so using it needs no other call; the rest short, to choose from.
export const found = (docs: Doc[], query: string, limit = 8) => rank(docs, query, limit).map((d, i) => (i ? (d.short ?? d.text) : d.text));

// BM25 with weighted fields: a word in a tool's name counts more than one in its description, and
// words most tools share ("list", "get") count little.
export function rank<T extends Doc>(docs: T[], query: string, limit: number): T[] {
  const want = [...new Set(words(query))];
  const index = docs.map((doc) => {
    const tf = new Map<string, number>();
    let len = 0;
    for (const [text, weight] of doc.fields) {
      for (const w of words(text)) {
        tf.set(w, (tf.get(w) ?? 0) + weight);
        len += weight;
      }
    }
    return { doc, tf, len };
  });
  const avg = index.reduce((a, d) => a + d.len, 0) / (index.length || 1) || 1;
  const idf = new Map(
    want.map((w) => {
      const n = index.filter((d) => d.tf.has(w)).length;
      return [w, Math.log(1 + (index.length - n + 0.5) / (n + 0.5))];
    }),
  );
  return index
    .map((d) => {
      const bm25 = want.reduce((sum, w) => {
        const f = d.tf.get(w) ?? 0;
        return sum + ((idf.get(w) ?? 0) * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * d.len) / avg));
      }, 0);
      // How much of the name was asked for: "list issues" is ListIssues before ListIssueLabels.
      const name = new Set(words(d.doc.fields[0]?.[0] ?? ""));
      const share = want.filter((w) => name.has(w)).length / (name.size || 1);
      return { doc: d.doc, score: bm25 * (1 + share * share) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.doc);
}
