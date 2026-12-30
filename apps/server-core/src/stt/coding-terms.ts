// SPEC-REF:
//   apps/server-core/src/stt/terminology-context.ts (the only consumer: the
//     Soniox `context` builder, which appends this list after the user's terms)
//   apps/server-core/src/compose/app-category.ts (`appCategoryFor` → 'coding')
//   scripts/eval/speech-quality/README.md (card CTX-1 — how the size was chosen)
//
// Card CTX-1 — the DEFAULT recognition vocabulary for a dictation whose target
// PC has a code editor or terminal focused.
//
// WHY THIS EXISTS. Soniox recognises developer jargon far better when it is told
// the words in advance (EVAL-1, 2026-10-13: English jargon WER 7.4% → 3.7%,
// exact-term recall 80% → 95% with a term list). Until this file the only list
// was the user's own scenario-card terms, and the production default is a user
// who never filled one — so the default user got no context at all.
//
// WHAT THIS IS NOT. Not user-visible copy (it is never rendered; it is data sent
// to the recognizer, in English because the vendor's vocabulary is English), not
// a dictionary (no aliases — aliases are wrong spellings and must never be fed
// to the recognizer, see buildSonioxContext), and not a replacement table.
//
// 🔴 ORDER IS PRIORITY. The list is sliced from the front
// (`CODING_DEFAULT_TERMS.slice(0, n)`) both by the product (under the shared
// size cap, after the user's own terms) and by the eval harness when it measures
// sizes. Put what developers say most and what is misheard most first: AI coding
// tools, languages, the big frameworks and clouds; the long tail goes last.
// Moving a term changes what a capped session receives.
//
// ⚠️ Some entries are also ordinary English words ("prompt", "agent", "Render",
// "Express", "Swift"). They are listed on purpose: in a code editor or terminal
// they are usually the technical term. Every listed term competes with the
// ordinary words that sound like it, so the bar for adding one is that the
// technical sense is the likely one in this setting. A few are written in an
// unambiguous form instead ("Golang", not "Go"), and some are left out
// entirely ("make").

import type { AppCategory } from '../compose/app-category';

export const CODING_DEFAULT_TERMS: readonly string[] = [
  // ── AI coding tools and model vocabulary ───────────────────────────────────
  'Claude Code', 'Claude', 'Anthropic', 'Cursor', 'GitHub Copilot', 'Copilot',
  'ChatGPT', 'OpenAI', 'Codex', 'Gemini', 'Ollama', 'LangChain', 'LLM', 'RAG',
  'embeddings', 'MCP', 'prompt',
  // ── languages, runtimes, package managers ─────────────────────────────────
  'TypeScript', 'JavaScript', 'Python', 'Rust', 'Golang', 'Kotlin', 'Swift',
  'Node.js', 'npm', 'pnpm', 'Yarn',
  // ── frameworks and build tools ────────────────────────────────────────────
  'React', 'Next.js', 'Vue', 'Vite', 'Tailwind', 'Flutter',
  // ── source control and CI ─────────────────────────────────────────────────
  'GitHub', 'GitHub Actions', 'Git', 'pull request',
  // ── cloud, containers, data ───────────────────────────────────────────────
  'Docker', 'Kubernetes', 'kubectl', 'AWS', 'Vercel', 'Cloudflare', 'Supabase',
  'PostgreSQL', 'Postgres', 'Redis', 'SQLite', 'MongoDB',
  // ── protocols and formats ─────────────────────────────────────────────────
  'API', 'JSON', 'YAML', 'OAuth', 'WebSocket', 'GraphQL', 'REST', 'gRPC',
  // ── AI tools, second tier ─────────────────────────────────────────────────
  'Windsurf', 'Cline', 'Aider', 'Hugging Face', 'LlamaIndex', 'llama.cpp',
  'LM Studio', 'vLLM', 'Mistral', 'DeepSeek', 'Llama', 'Qwen', 'Perplexity',
  'fine-tuning', 'vector database', 'pgvector', 'Pinecone', 'tokenizer',
  'system prompt', 'agent',
  // ── languages, second tier ────────────────────────────────────────────────
  'Java', 'C#', 'C++', '.NET', 'PHP', 'Ruby', 'Scala', 'Elixir', 'Dart',
  'Bash', 'PowerShell', 'SQL', 'Deno', 'Bun', 'WebAssembly',
  // ── frameworks and libraries, second tier ─────────────────────────────────
  'Svelte', 'SvelteKit', 'Angular', 'Nuxt', 'Remix', 'Astro', 'Express',
  'NestJS', 'FastAPI', 'Django', 'Flask', 'Spring Boot', 'Rails', 'Laravel',
  'Tauri', 'Electron', 'React Native', 'Expo', 'Redux', 'Zustand', 'Prisma',
  'Drizzle', 'Zod', 'tRPC', 'shadcn', 'webpack', 'esbuild', 'Turborepo',
  'Vitest', 'Jest', 'Playwright', 'Cypress', 'pytest', 'ESLint', 'Prettier',
  'useEffect', 'useState', 'npx', 'pip', 'Cargo',
  // ── cloud and infrastructure, second tier ─────────────────────────────────
  'Azure', 'GCP', 'Google Cloud', 'Lambda', 'S3', 'EC2', 'Terraform', 'Helm',
  'Nginx', 'Netlify', 'Firebase', 'Heroku', 'Fly.io', 'Render', 'DigitalOcean',
  'Stripe', 'Sentry',
];

/** Card CTX-1 — total terms (user + default) the coding default may fill up
 *  to; equal to the list length, so a user with no dictionary gets all of it.
 *
 *  MEASURED, 2026-10-13 (scripts/eval/speech-quality, Soniox stt-rt-v5, TTS
 *  audio, 47 jargon/name items + 56 non-jargon controls; full table in the
 *  card CTX-1 report). Errors on the jargon items vs no context:
 *    en    24 edits → 50 terms 15 · 150 terms 17 · 300 terms 18
 *    mixed  6 edits → 50 terms  7 · 150 terms  3 · 300 terms  3
 *  50 vs 150 vs 300 on English is within run-to-run noise; 50 did not help
 *  mixed Chinese/English, 300 bought nothing over 150. Controls at 150: en
 *  16 → 11 edits, zh 2 → 2, mixed 0 → 0 — no harm seen. The sizes were the
 *  first 50/150/300 entries of the longer list in this file's first commit;
 *  everything past 150 has been removed since (a term past the cap is never
 *  sent, so keeping it would be dead data). */
export const CODING_DEFAULT_TERMS_CAP = 150;

/** How much of the list an English session may be sent: its first 50 entries.
 *  They follow the user's own terms, and the two together still stop at
 *  {@link CODING_DEFAULT_TERMS_CAP}.
 *  Soniox bills the vocabulary as input text on every request, and on English
 *  the first 50 entries do as much as all 150 (owner, 2026-12-26).
 *
 *  Measured 2026-12-26 on stt-rt-v6, English, two or three runs each:
 *
 *  |                               | no list | 50 terms   | 150 terms  |
 *  | 29 jargon items, edits        | 20      | 12, 12, 9  | 10, 9, 10  |
 *  | 27 ordinary items, edits      | 9       | 6, 6, 6    | 6, 6, 6    |
 *  | 40 dictation items, edits     | 45      | 40, 40     | 39, 40     |
 *  | input text billed per request | 0       | 230 tokens | 595 tokens |
 *
 *  Not proven: the terms past the 50th were spoken only 10 times in that
 *  speech (9 right at 50, 10 right at 150), so an English speaker who says many
 *  of the rarer names may see more of them misspelled. */
export const CODING_DEFAULT_TERMS_ENGLISH = 50;

/** The part of [terms] a session may be sent, by its language. English only by
 *  its own tag (`en`, `en-US`): somebody mixing Chinese and English runs a
 *  Chinese session, and 50 did not help that speech (table above). No language, or one we do not know ⇒ the full list. */
export function defaultTermsForLanguage(terms: readonly string[], language: string | undefined): readonly string[] {
  const base = language?.trim().toLowerCase().split(/[-_]/u)[0];
  return base === 'en' ? terms.slice(0, CODING_DEFAULT_TERMS_ENGLISH) : terms;
}

/** NR-245: the category default list, or none. The ONE gate both the
 *  recognizer's context (stt/engine-factory.ts sonioxDefaultTermsFor) and the
 *  polish guard's known terms (stt-polish-guard.ts) read: only a code editor
 *  or terminal gets the coding vocabulary. This is the whole list in every
 *  language: {@link defaultTermsForLanguage} limits what is sent to the recognizer
 *  and is the factory's to apply; the guard asks which words are real terms, and
 *  that answer costs nothing to keep complete. */
export function categoryDefaultTerms(category: AppCategory | undefined): readonly string[] {
  return category === 'coding' ? CODING_DEFAULT_TERMS : [];
}
