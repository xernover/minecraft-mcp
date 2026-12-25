import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import type * as z from 'zod/v4';
import type { WaitOptions } from '../actions.js';
import { ToolError, errorMessage } from '../errors.js';
import { log } from '../log.js';

interface ToolConfig<S extends z.ZodObject> {
  title: string;
  description: string;
  input: S;
  readOnly?: boolean;
  destructive?: boolean;
}

/** What a tool handler can use from the request it serves. */
export interface RequestContext {
  signal: AbortSignal;
  /** Sends a progress update, if the client asked for them. */
  progress(done: number, total: number, message: string): void;
}

/** Shorter than the usual 60 s client limit, so the assistant stays able to call stop_action. */
const WAIT_MS = 20_000;

export function waitOptions(ctx: RequestContext): WaitOptions {
  return { waitMs: WAIT_MS, signal: ctx.signal, onProgress: (p) => ctx.progress(p.done, p.total, p.message) };
}

/** Registers a text tool with uniform error reporting. */
export function addTool<S extends z.ZodObject>(
  server: McpServer,
  name: string,
  config: ToolConfig<S>,
  handler: (args: z.output<S>, ctx: RequestContext) => Promise<string> | string,
): void {
  server.registerTool(
    name,
    {
      title: config.title,
      description: config.description,
      inputSchema: config.input as z.ZodObject,
      annotations: {
        readOnlyHint: config.readOnly ?? false,
        destructiveHint: config.destructive ?? false,
        openWorldHint: false,
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const progressToken = ctx.mcpReq._meta?.progressToken;
      let sent = 0;
      const request: RequestContext = {
        signal: ctx.mcpReq.signal,
        progress: (done, total, message) => {
          // The protocol requires the number to grow with every update.
          if (progressToken === undefined || done <= sent) return;
          sent = done;
          ctx.mcpReq
            .notify({ method: 'notifications/progress', params: { progressToken, progress: done, total, message } })
            .catch((err: unknown) => log.debug('Progress update not sent:', errorMessage(err)));
        },
      };
      try {
        const text = await handler(args as z.output<S>, request);
        return { content: [{ type: 'text', text }] };
      } catch (err) {
        if (!(err instanceof ToolError)) log.error(`${name} failed:`, err);
        const text =
          err instanceof ToolError
            ? err.message
            : `${name} failed unexpectedly: ${errorMessage(err)}\nTry next: call get_status to check the connection, then retry once.`;
        return { content: [{ type: 'text', text }], isError: true };
      }
    },
  );
}
