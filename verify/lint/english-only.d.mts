// Hand-written declaration for english-only.mjs, so that
// apps/server-core/test/*.ts can import it (see strip-ts-comments.d.mts).
export declare function sentences(text: string): string[];
export declare function sentenceProblem(sentence: string): string | null;
export declare function foreignCharacters(text: string): string[];
export declare function englishProblems(text: string): string[];
