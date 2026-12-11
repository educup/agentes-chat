/** Space kept free for the estimate's error and what the provider adds. */
export const CONTEXT_MARGIN = 0.05;

/** Default cap on input tokens, even when the model's context window has room for more. */
export const MAX_CONTEXT_TOKENS = 500_000;

/** Input tokens a request may have after reserving the output and provider margin. */
export const contextBudgetTokens = (windowTokens: number, maxOutputTokens: number, maxTokens = MAX_CONTEXT_TOKENS) =>
  Math.min(maxTokens, Math.max(0, windowTokens - maxOutputTokens - Math.ceil(windowTokens * CONTEXT_MARGIN)));
