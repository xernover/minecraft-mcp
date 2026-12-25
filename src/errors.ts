/** An expected failure, phrased for the assistant: what failed, and what to try next. */
export class ToolError extends Error {
  constructor(
    readonly what: string,
    readonly next: string,
  ) {
    super(`${what}\nTry next: ${next}`);
    this.name = 'ToolError';
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}
