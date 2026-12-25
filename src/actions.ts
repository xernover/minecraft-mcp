/**
 * Runs one long action at a time (walking, following, building).
 *
 * A tool call waits only briefly for its action. After that the action goes on
 * in the background, because a client that is still waiting for one tool call
 * can't make another one, and would have no way to call stop_action.
 */
import { ToolError, errorMessage } from './errors.js';
import { log } from './log.js';

export interface ActionContext {
  signal: AbortSignal;
  /** Reports how far along the action is. */
  progress(done: number, total: number, message: string): void;
}

export interface ActionOptions {
  /** Shown to the assistant, such as "walking to 10 64 5". */
  title: string;
  timeoutMs: number;
  /** Open-ended actions such as following end when another action starts. */
  yields?: boolean;
  run(ctx: ActionContext): Promise<string>;
}

export type ActionState = 'running' | 'done' | 'failed' | 'stopped';

export interface Action {
  id: number;
  title: string;
  state: ActionState;
  startedAt: number;
  endedAt?: number;
  progress?: { done: number; total: number; message: string };
  /** Result or error text once finished. */
  outcome?: string;
  finished: Promise<void>;
}

interface Running extends Action {
  controller: AbortController;
  yields: boolean;
  listeners: Set<(p: NonNullable<Action['progress']>) => void>;
}

export interface WaitOptions {
  waitMs: number;
  /** The request's own cancellation, which stops the action while it is being waited on. */
  signal?: AbortSignal;
  onProgress?: (p: NonNullable<Action['progress']>) => void;
}

const STOP_GRACE_MS = 5_000;

export class ActionManager {
  #current: Running | undefined;
  #last: Action | undefined;
  #nextId = 1;

  get current(): Action | undefined {
    return this.#current;
  }

  get latest(): Action | undefined {
    return this.#current ?? this.#last;
  }

  /** Starts an action and waits up to waitMs for it. Resolves with text for the assistant. */
  async start(options: ActionOptions, wait: WaitOptions): Promise<string> {
    if (this.#current?.yields) await this.stop(`replaced by ${options.title}`);
    if (this.#current) {
      throw new ToolError(
        `The character is busy: ${this.#current.title}.`,
        'wait for it with get_action, or call stop_action first.',
      );
    }
    const action = this.#launch(options);
    return this.#waitFor(action, wait);
  }

  /** Waits for the running action again, for example from get_action. */
  async wait(wait: WaitOptions): Promise<void> {
    if (this.#current) await settled(this.#current.finished, wait.waitMs, wait.signal);
  }

  /** Stops the running action and waits until it has really ended. */
  async stop(reason: string): Promise<Action | undefined> {
    const action = this.#current;
    if (!action) return undefined;
    action.controller.abort(new Error(reason));
    if (!(await settled(action.finished, STOP_GRACE_MS))) {
      throw new ToolError(`Asked "${action.title}" to stop, but it has not ended yet.`, 'call get_action in a few seconds.');
    }
    return action;
  }

  #launch(options: ActionOptions): Running {
    const controller = new AbortController();
    const action: Running = {
      id: this.#nextId++,
      title: options.title,
      state: 'running',
      startedAt: Date.now(),
      controller,
      yields: options.yields ?? false,
      listeners: new Set(),
      finished: Promise.resolve(),
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('timed out'));
    }, options.timeoutMs);

    const ctx: ActionContext = {
      signal: controller.signal,
      progress: (done, total, message) => {
        action.progress = { done, total, message };
        for (const listener of action.listeners) listener(action.progress);
      },
    };
    this.#current = action;
    log.info(`Action ${action.id} started: ${action.title}`);
    action.finished = (async () => {
      try {
        action.outcome = await options.run(ctx);
        action.state = 'done';
      } catch (err) {
        const where = action.progress ? ` It got to: ${action.progress.message}.` : '';
        if (timedOut) {
          action.state = 'failed';
          action.outcome = `Timed out after ${Math.round(options.timeoutMs / 1000)} s while ${action.title}.${where}\nTry next: allow more time, or split it into smaller steps.`;
        } else if (controller.signal.aborted) {
          action.state = 'stopped';
          action.outcome = `Stopped while ${action.title} (${errorMessage(controller.signal.reason)}).${where}`;
        } else {
          action.state = 'failed';
          action.outcome =
            err instanceof ToolError ? err.message : `Failed while ${action.title}: ${errorMessage(err)}.${where}\nTry next: call get_status, then retry once.`;
          if (!(err instanceof ToolError)) log.error(`Action ${action.id} failed:`, err);
        }
      } finally {
        clearTimeout(timer);
        action.endedAt = Date.now();
        action.listeners.clear();
        this.#last = action;
        this.#current = undefined;
        log.info(`Action ${action.id} ${action.state}`);
      }
    })();
    return action;
  }

  async #waitFor(action: Running, { waitMs, signal, onProgress }: WaitOptions): Promise<string> {
    const cancel = () => action.controller.abort(new Error('cancelled by the user'));
    if (signal?.aborted) cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    if (onProgress) action.listeners.add(onProgress);
    const ended = await settled(action.finished, waitMs);
    // Once this returns, the request is over and must no longer control the action.
    signal?.removeEventListener('abort', cancel);
    if (onProgress) action.listeners.delete(onProgress);
    if (!ended) {
      return `${describeAction(action)}\nIt continues in the background. Use get_action to check on it or stop_action to end it.`;
    }
    if (action.state === 'failed') throw new ActionFailure(action.outcome ?? 'The action failed.');
    return action.outcome ?? 'Done.';
  }
}

/** Carries an already complete message, so nothing is appended to it. */
export class ActionFailure extends ToolError {
  constructor(message: string) {
    super(message, '');
    this.message = message;
  }
}

export function describeAction(action: Action): string {
  const seconds = Math.round(((action.endedAt ?? Date.now()) - action.startedAt) / 1000);
  const head = `Action ${action.id}, ${action.title}: ${action.state} (${seconds} s)`;
  if (action.state === 'running') return action.progress ? `${head}. ${action.progress.message}` : head;
  return `${head}\n${action.outcome ?? ''}`.trimEnd();
}

/** True if the promise settled within the time given. */
async function settled(promise: Promise<unknown>, ms: number, signal?: AbortSignal): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const limit = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    onAbort = () => resolve(false);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise.then(() => true, () => true), limit]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}
