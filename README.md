# Minecraft MCP server

Lets Claude control its own character in your Minecraft Java world: walk around, look at things, chat, and build, with undo.

You play as yourself. Claude joins as a second player, and you talk to it in Claude Code or Claude Desktop.

## What you need

- **Minecraft Java Edition 26.1.2.** This is the newest version that Mineflayer, the library that plays the character, supports (26.1 to 26.1.2). Newer versions such as 26.3 or 26.4 don't work yet.
- **Node.js 22.12 or newer.** Check with `node --version`.
- **Claude Code or Claude Desktop.**

## Setup

### 1. Build the server (once)

```sh
git clone https://github.com/xernover/minecraft-mcp.git
cd minecraft-mcp
npm install
npm run build
```

### 2. Add it to Claude

**Claude Code:** run this in the same folder.

```sh
claude mcp add --scope user minecraft -- node "$PWD/dist/index.js"
```

Check it with `claude mcp list`, which should show `minecraft` as connected. Then start a new Claude Code session.

**Claude Desktop:** open Settings > Developer > Edit Config, add this, and restart the app. Use the full path, because `~` doesn't work here (on Windows, write `\\` between folders).

```json
{
  "mcpServers": {
    "minecraft": {
      "command": "node",
      "args": ["/full/path/to/minecraft-mcp/dist/index.js"]
    }
  }
}
```

### 3. Open your world

1. Start Minecraft 26.1.2 and open a world in **Creative** with **Allow Commands: On**.
2. Press **Esc > Open to LAN**. Set Game Mode to **Creative** and Allow Commands to **On**.
3. Click **Start LAN World**.

Do step 3 each time you play. You don't need the port number.

### 4. Talk to Claude

- "Join my Minecraft world and come to me."
- "Build a small oak cabin next to me, with a door and windows."
- "Undo that."
- "Follow me." / "Stop."

## Mods

Fabric mods are mostly fine. Known exception: **Essential** must be disabled in that profile, because it only lets in players with a Minecraft account.

If a mod adds new blocks, `get_status` warns you. The character can't recognize those blocks, and undo can't restore them.

## Other servers, including cracked ones

The character has no Minecraft account, so it can only join servers in offline mode ("cracked"). List them in the settings, and Claude can join them by name. It can't join an address that isn't listed. Run this in the project folder:

```sh
claude mcp remove --scope user minecraft
claude mcp add --scope user minecraft \
  --env MC_SERVERS=friends=play.example.com,smp=10.0.0.5:25570 \
  --env MC_PASSWORD_SMP=choose-a-new-password \
  -- node "$PWD/dist/index.js"
```

Then say "join the smp server".

- `MC_PASSWORD_<NAME>` is only needed if the server asks players to `/register` or `/login`. Use a password you use nowhere else: it is stored as plain text in the Claude settings, and the server's owner may be able to see it.
- The server must accept Minecraft 26.1.2 or older. A newer server works if it has the ViaVersion and ViaBackwards plugins. The block tools need 1.13 or newer.
- Without permission to use `/fill`, the character builds by hand, which needs creative mode.
- On these servers, builds send about one command per second, because faster players get kicked for spam. A large house takes around ten minutes.
- Many servers ban bots. Ask the owner first.

## Tools

| Group | Tool | What it does |
| --- | --- | --- |
| Connection | `connect` | Join the LAN world, or a listed server by name |
| Status | `get_status` | Position, health, game mode, inventory, current action |
| | `look_around` | Nearby blocks, creatures and players |
| Movement | `go_to` | Walk to coordinates. Never digs or places blocks |
| | `follow_player` | Follow until stopped |
| | `look_at`, `jump` | Look at a position or player; jump |
| Building | `place_block`, `break_block` | One block |
| | `fill_region` | Fill, clear, hollow box or walls, optionally replacing only some blocks |
| | `build_structure` | Build from a list of relative positions or boxes |
| | `confirm_build` | Place a build after its preview |
| | `undo_last_build` | Put back what was there, up to 20 builds per world, also after a restart |
| World | `find_blocks` | Nearest blocks of a type |
| | `inspect_region` | Block counts and a small map of each layer |
| Chat | `send_chat`, `read_chat` | Talk and listen |
| Control | `get_action`, `stop_action` | Check or stop a long action |

## How building works

- **Commands or by hand.** With cheats on it uses `/fill` and `/setblock`. Otherwise it flies around and places blocks one at a time. By hand it can't control which way stairs or doors face, and it can't place water or lava.
- **Previews.** Nothing is placed until you agree if a build has more than 500 blocks, would destroy something with contents (such as a chest), or has a player standing in it.
- **Limits.** 100,000 blocks per build with commands and 1,000 by hand. The area must be loaded, so the character has to be within roughly 100 blocks.
- **Large fills** are split automatically to stay under the game's limit per command.

### xQc mode

Say "build it in xQc mode" and up to 30 extra characters, `ClaudeBuilder01` to `ClaudeBuilder30`, join, build by hand all at once as fast as they can, and leave again. Undo works as usual, also in xQc mode.

- **A LAN world holds 8 players.** That is a fixed limit of the game, so next to you and Claude there is room for 6 more builders. All 30 only fit on a real server with enough free slots.
- **Other servers need your permission first.** Set `MC_XQC_SERVERS` to the names from `MC_SERVERS` where this is allowed, and only do it where the owner agrees to a crowd of bots.
- New players must join in creative mode. On other servers they join one at a time, and some servers make each one wait a few seconds.
- The limit is 10,000 blocks per build, and your computer has to run all the builders.

### What undo can't restore

- Contents of chests, furnaces and other containers
- Text on signs, banner patterns, heads
- Paintings, item frames, mobs, dropped items
- Side effects outside the build, such as water that flowed, sand that fell, or covered grass that turned to dirt
- Blocks added by mods

If someone changed a block after the build, undo leaves it alone and says so.

## Safety

- There is no tool that runs commands. The server only ever sends `/fill` and `/setblock` with checked values, plus `/login` and `/register` if you set a password. `send_chat` refuses anything that would run as a command.
- Chat, names and other text from the game are labelled as untrusted, so Claude is told not to follow instructions in them.
- While your world is open to LAN, other people on your network may be able to join it.

## Settings

All optional. Set them with `--env NAME=value` in Claude Code, or in an `"env": {}` block in Claude Desktop.

| Name | Default | Meaning |
| --- | --- | --- |
| `MC_USERNAME` | `Claude` | The character's name |
| `MC_HOST` | `localhost` | Computer that runs the LAN world |
| `MC_PORT` | found automatically | Fixed LAN port |
| `MC_SERVERS` | none | Other servers: `name=address` or `name=address:port`, separated by commas |
| `MC_PASSWORD_<NAME>` | none | Password for that server's `/login` |
| `MC_CONFIRM_ABOVE` | `500` | Preview builds larger than this |
| `MC_XQC_BUILDERS` | `30` | Extra characters in xQc mode, up to 50 |
| `MC_XQC_SERVERS` | none | Servers from `MC_SERVERS` where xQc mode is allowed. LAN always is |
| `MC_XQC_MAX_BLOCKS` | `10000` | Largest build in xQc mode |
| `MC_SERVER_COMMAND_MS` | `1200` | Wait between build commands on servers. Use `0` only if the server has no spam limit for the character |
| `MC_MAX_BLOCKS` | `100000` | Largest build with commands |
| `MC_MAX_BLOCKS_BY_HAND` | `1000` | Largest build by hand |
| `MC_SERVER_COMMAND_MS` | `1200` | Pause between build commands on listed servers, to avoid spam kicks. LAN worlds aren't slowed down |
| `MC_CONNECT_TIMEOUT_SECONDS` | `30` | How long joining may take |
| `MC_STATE_DIR` | `~/.local/state/minecraft-mcp` | Where undo information is kept (on Windows: `%LOCALAPPDATA%\minecraft-mcp`) |
| `MC_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. Logs go to stderr |

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "No world opened to LAN was found" | Open the world to LAN. If it is open, tell Claude the port shown in the game chat |
| "The game wants a verified Minecraft account" | Disable the Essential mod in that profile and restart the game |
| "Mineflayer doesn't support yet" | Use a Minecraft 26.1.2 profile |
| "Cheats are off for this character" | Open the world to LAN again with Allow Commands: On |
| "Someone named Claude is already in the world" | Another Claude window is connected. Close it, or set another `MC_USERNAME` |
| Your chat fills up with build messages | Run `/gamerule send_command_feedback false` in the game. Building still works |

If the connection drops, the character tries to rejoin for about a minute and a half. If you closed the world, open it again and ask Claude to connect.

## Development

See [docs/how-it-works.md](docs/how-it-works.md) for the design and what has been tested.

```sh
npm test            # builds, then runs all tests against a simulated game
npm run typecheck
node scripts/live-check.ts connect look_around   # calls tools in your real, open world
```

## License

[MIT](LICENSE). This is an unofficial project, not affiliated with Mojang, Microsoft or Anthropic.
