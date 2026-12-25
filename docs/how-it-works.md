# How it works

Claude talks to this server over stdio using the Model Context Protocol. The server plays a second character in the world through [Mineflayer](https://github.com/PrismarineJS/mineflayer).

## Code map

| Path | Purpose |
| --- | --- |
| `src/index.ts`, `src/server.ts` | Start-up, and wiring the parts together |
| `src/config.ts` | Settings from environment variables |
| `src/actions.ts` | One long action at a time, with progress, timeout and stop |
| `src/bot/` | Joining, reconnecting, Fabric handshake, movement, status, chat |
| `src/build/` | Geometry, planning, commands, building by hand, undo |
| `src/tools/` | The 19 MCP tools |
| `test/` | Tests, including a small simulated game in `test/helpers/` |

## Joining

- The port of a LAN world is found by looking at the ports of running Java processes, or from Minecraft's LAN broadcast.
- Fabric refuses players who can't receive its list of mod content. The character accepts that list, warns if mods add blocks, and leaves if normal block numbers have changed.
- After a dropped connection it retries with growing pauses. It doesn't retry after being kicked on purpose.

## Long actions

A tool call waits up to about 20 seconds. After that the action continues in the background, so the assistant can still call `get_action` or `stop_action`.

## Building

1. The request becomes a plan: a list of boxes, each of one block type.
2. Large builds, and builds that would destroy contents or bury a player, return a preview.
3. What was there before is saved to disk. If saving fails, nothing is built.
4. The plan is carried out with `/fill` and `/setblock`, split to fit the game's limit, or by hand.
5. The result is compared with the plan, and differences are reported.

When breaking blocks by hand, a block only counts as removed once the game confirms it.

### xQc mode

Each extra builder is a full player with its own connection. The build is cut into small tiles, 3 blocks high. Every builder keeps taking the lowest, nearest free tile and works from above it. Only one builder works in a column at a time, so nobody gets walled in. Builders don't wait for one block before sending the next, but a block only counts once the game has reported it. Refused blocks are tried again, and builders with nothing to do fly out of the way, because the game doesn't place blocks where a player is.

## Safety

- No tool runs arbitrary commands. Build commands are made from validated block names and coordinates.
- Servers other than the LAN world must be listed in the settings, so chat can't talk the assistant into joining an unknown address.
- Text from the game is cleaned and labelled as untrusted. This lowers the risk of prompt injection but can't rule it out.

## What has been tested

- **In a real 26.1.2 LAN world:** joining, status, movement, chat, building both ways, previews, stopping and undo.
- **Not yet tried in a real world:** xQc mode. The automated tests cover it.
- **By the automated tests, against a simulated game:** the features above, plus reconnecting and joining listed servers with `/register` or `/login`. Real servers and their plugins vary, so expect some differences.
