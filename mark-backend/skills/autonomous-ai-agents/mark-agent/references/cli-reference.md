# Mark CLI Reference

Live sources when anything looks stale: `mark --help`, `mark <command> --help`,
https://markagent.com/docs/reference/cli-commands

### Global Flags

```
mark [flags] [command]        (no subcommand = interactive chat)

  --version, -V             Show version
  -z, --oneshot PROMPT      One-shot: print ONLY the final response (for scripts/pipes)
  -m MODEL  --provider P    Model/provider override for this invocation
  -t, --toolsets LIST       Comma-separated toolsets for this invocation
  --resume, -r SESSION      Resume session by ID or title
  --continue, -c [NAME]     Resume by name, or most recent session
  --worktree, -w            Isolated git worktree mode (parallel agents)
  --skills, -s SKILL        Preload skills (comma-separate or repeat)
  --profile, -p NAME        Use a named profile
  --yolo                    Skip dangerous command approval
  --tui / --cli             Force the Ink TUI / classic REPL
  --ignore-rules            Skip AGENTS.md/SOUL.md/memory/skill injection
  --safe-mode               Disable ALL customizations (troubleshooting)
  --pass-session-id         Include session ID in system prompt
```

### Chat

```
mark chat [flags]
  -q, --query TEXT          Single query, non-interactive
  --image PATH              Attach a local image to a single query
  -Q, --quiet               Suppress banner, spinner, tool previews
  --checkpoints             Enable filesystem checkpoints (/rollback)
  --max-turns N             Cap tool-calling iterations
  --source TAG              Session source tag (default: cli)
```
(plus the global flags above)

### Configuration

```
mark setup [section]      Wizard (model|tts|terminal|gateway|tools|agent)
mark model                Interactive model/provider picker
mark fallback [add|remove|list]  Fallback provider chain
mark config [show|edit|get|set|unset|path|env-path|check|migrate]
mark login / logout       OAuth sign-in / clear stored auth
mark doctor [--fix]       Check dependencies and config
mark status [--full]      Component summary (--full: every section)
```

### Tools & Skills

```
mark tools [list|enable NAME|disable NAME]   Per-platform toolsets (curses UI with no args)

mark skills list|browse|search QUERY|inspect ID
mark skills install ID    Hub identifier OR a direct https://…/SKILL.md URL
mark skills config        Enable/disable skills per platform
mark skills check|update|uninstall|publish PATH
mark skills tap add REPO  Add a GitHub repo as a skill source
mark bundles              Skill bundles (one /<name> alias loads several skills)
```

### MCP Servers

```
mark mcp add NAME (--url or --command) | remove | list | test NAME
mark mcp add NAME --url URL --auth oauth   Remote server with OAuth sign-in
mark mcp configure NAME             Toggle tool selection
mark mcp-serve                      Run Mark as an MCP server (mcp-serve plugin)
```
Details (transport, tool discovery): `references/native-mcp.md`.

### Gateway (Messaging Platforms)

```
mark gateway run|install|start|stop|restart|status|setup
```

20+ platforms: Telegram, Discord, Slack, WhatsApp (Baileys + Business Cloud API), iMessage (Photon — `mark photon setup`), Signal, Email, SMS, Matrix, Mattermost, Teams, LINE, SimpleX, ntfy, Google Chat, Home Assistant, DingTalk, Feishu, WeCom, Weixin, API Server, Webhooks. Open WebUI connects via the API Server adapter. Most adapters ship under `plugins/platforms/`.
Docs: https://markagent.com/docs/user-guide/messaging/

### Sessions

```
mark sessions list|browse|rename ID TITLE|delete ID|export OUT|prune|stats
```

### Cron / Webhooks

```
mark cron list|create SCHED|edit ID|pause|resume|run ID|remove|status
    Schedules: '30m', 'every 2h', '0 9 * * *', ISO timestamp
mark webhook subscribe NAME|list|remove NAME|test NAME
```
Webhook payloads/routes: `references/webhooks.md`.

### Profiles

```
mark profile list|create NAME (--clone|--clone-all|--clone-from)|use|show|delete
mark profile rename A B | alias NAME | export NAME | import FILE
mark profile migrate-identity A B   Retry a completed rename's session/routing identity migration
```

### Credentials & Pools

```
mark auth                 Interactive credential manager
mark auth add [PROVIDER]  Add OAuth or API-key credential (nous, openai-codex, qwen-oauth, …)
mark auth list|remove P IDX|reset PROVIDER|status
```
Multiple credentials per provider form a pool that rotates automatically and skips exhausted keys.

### Other

```
mark desktop / gui        Native desktop app
mark dashboard            Web admin panel + embedded chat (--stop / --status)
mark proxy                OpenAI-compatible local proxy backed by an OAuth provider
mark portal               Quick setup / sign in via Nous Portal
mark kanban <verb>        Multi-agent work-queue board
mark project              Named multi-folder workspaces (see references/projects-and-folders.md)
mark skin list|use|set    Switch/tweak skins (see references/themes.md)
mark pets <verb>          Pet mascots (see references/petdex.md)
mark memory setup|status|off|reset   Memory provider
mark secrets bitwarden|onepassword   External secret stores
mark moa                  Mixture-of-Agents slots
mark hooks / security / backup / import / checkpoints / console
mark logs [-f] [errors]   View agent/error logs
mark send                 One-off message through a gateway platform
mark pairing / plugins / insights / journey / computer-use
mark acp                  ACP server (IDE integration)
mark completion bash|zsh|fish
mark update / uninstall
```

Plugin- and provider-supplied subcommands (e.g. `mark photon setup`) only appear once their plugin is installed/active. Importing from OpenClaw, Claude Code, Codex CLI or Cursor (`mark import-agent <agent>`, plus the older `mark claw migrate|cleanup`) comes from the `agent-importers` plugin; a fresh `mark setup` that finds one of those agents offers to install it.

### Where to Find Things

| Looking for... | Location |
|---|---|
| Config options | `mark config edit` · [Configuration docs](https://markagent.com/docs/user-guide/configuration) |
| Tools / toolsets | `mark tools list` · [Tools reference](https://markagent.com/docs/reference/tools-reference) |
| Skills catalog | `mark skills browse` · [Skills catalog](https://markagent.com/docs/reference/skills-catalog) |
| Provider setup | `mark model` · [Providers guide](https://markagent.com/docs/integrations/providers) |
| Env variables | `mark config env-path` · [Env vars reference](https://markagent.com/docs/reference/environment-variables) |
| Gateway logs | `~/.mark/logs/gateway.log` (or `mark logs`) |
| Sessions | `mark sessions browse` (reads state.db) |
