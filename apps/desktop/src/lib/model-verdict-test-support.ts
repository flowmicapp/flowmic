// Test support: the server's half of the model status answer.
//
// The desktop does not work out which model a language gets (book 06 §3.1 ⑥);
// it renders `language_models`. A fixture that lists packs therefore has to say
// what the server would have said about them, and this fills that in for the
// SMALL fixtures the older suites use. It is a stand-in, not the ladder: the
// server's own functions are pinned in
// apps/server-core/test/model-language-match.test.ts, and a case whose subject
// is the verdict spells the verdict out itself.

type Row = Record<string, unknown>;

/** `body` plus `language_models` / `last_spoken_lang`, unless it has them. */
export function withVerdicts(body: Row): Row {
  const catalog = (body.catalog as Row[]).filter((c) => c.streaming !== 'streaming' && c.works_here !== false);
  const models = body.models as Row[];
  const picks = body.selected_by_lang as Record<string, string>;
  const rank = (c: Row): number => ['recommended', 'multilingual', 'lite'].indexOf(c.tier as string);
  const ready = (id: unknown): boolean => models.some((m) => m.model_id === id && m.state === 'ready');
  const language_models: Record<string, { recommended: unknown; opens: unknown; worth_replacing: boolean }> = {};
  for (const lang of [...(body.spoken_langs as string[]), '*']) {
    const ids = catalog
      .filter((c) => lang === '*' || (c.spoken as string[]).includes(lang))
      .sort((a, b) => rank(a) - rank(b))
      .map((c) => c.model_id);
    const pick = picks[lang];
    const opens = (pick !== undefined && ids.includes(pick) && ready(pick) ? pick : ids.find(ready)) ?? null;
    language_models[lang] = {
      recommended: ids[0] ?? null, opens, worth_replacing: opens !== null && opens !== ids[0],
    };
  }
  return { language_models, last_spoken_lang: null, ...body };
}
