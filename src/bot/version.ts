import minecraftData from 'minecraft-data';
import mineflayer from 'mineflayer';
import { ToolError } from '../errors.js';

export const RECOMMENDED_VERSION = '26.1.2';

/** Mineflayer exports this at runtime but its type definitions omit it in some releases. */
const newestTested = (mineflayer as unknown as { latestSupportedVersion: string }).latestSupportedVersion;

function protocolOf(version: string): number | undefined {
  try {
    return minecraftData(version)?.version.version;
  } catch {
    return undefined;
  }
}

/**
 * Maps a server's status reply to a version Mineflayer can speak, or explains why it can't.
 * Servers often accept other versions than the one they report (ViaVersion, ViaBackwards),
 * so for those an unusable version means: try the newest we have and let the server decide.
 */
export function resolveVersion(protocol: number, reportedName: string, lan = true): string {
  const newest = protocolOf(newestTested) ?? 0;
  const usable = minecraftData.versions.pc.find(
    (v) => v.version === protocol && protocol <= newest && protocolOf(v.minecraftVersion ?? '') === protocol,
  );
  if (usable?.minecraftVersion) return usable.minecraftVersion;
  if (!lan) return newestTested;
  throw new ToolError(
    `The game is running Minecraft ${reportedName}, which Mineflayer doesn't support yet (newest supported: ${newestTested}.x).`,
    `open a world with a Minecraft ${RECOMMENDED_VERSION} profile, open it to LAN, then call connect again.`,
  );
}
