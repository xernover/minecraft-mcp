import type { Bot } from 'mineflayer';
import { log } from '../log.js';

const MAX_TRIES = 2;
const MIN_GAP_MS = 3_000;

/**
 * Many offline-mode servers ask players to "/register" once and "/login" on every
 * visit. This answers those prompts with the password from the settings. It is the
 * only place besides building that sends commands, and the text is fixed.
 */
export function answerLoginPrompts(bot: Bot, password: string): void {
  const tries = { login: 0, register: 0 };
  let last = 0;
  bot.on('message', (message, position) => {
    if (position === 'chat') return; // Written by a player, not the server.
    const prompt = /\/(login|register)\b/i.exec(message.toString())?.[1]?.toLowerCase() as keyof typeof tries | undefined;
    if (!prompt || tries[prompt] >= MAX_TRIES || Date.now() - last < MIN_GAP_MS) return;
    tries[prompt]++;
    last = Date.now();
    log.info(`Answering the server's /${prompt} prompt`);
    bot.chat(prompt === 'login' ? `/login ${password}` : `/register ${password} ${password}`);
  });
}
