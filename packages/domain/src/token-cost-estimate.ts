/** Prices are integer microcurrency units per one million tokens. */
export interface TokenCostEstimateInput {
  input_tokens: number;
  output_tokens: number;
  input_price_per_million: number;
  output_price_per_million: number;
}

/** Cost for the supplied token counts and prices in microcurrency units, rounded upward. */
export function estimateTokenCost(input: TokenCostEstimateInput): number | null {
  const values = [input.input_tokens, input.output_tokens, input.input_price_per_million, input.output_price_per_million];
  if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) return null;
  const total = BigInt(input.input_tokens) * BigInt(input.input_price_per_million)
    + BigInt(input.output_tokens) * BigInt(input.output_price_per_million);
  const rounded = (total + 999_999n) / 1_000_000n;
  return rounded <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(rounded) : null;
}
