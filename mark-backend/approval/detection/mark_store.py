"""Shell-path patterns for the Mark home and its protected stores (#109367).

The terminal approval gate (approval.detection.patterns) prompts before destructive verbs reach these
targets; the store list is MARK_PROTECTED_SUBPATHS, shared with agent.file_safety's write deny.
"""
import re

from mark_cli.home_data_layout import MARK_PROTECTED_SUBPATHS

# The Mark home itself and the application-owned stores the file tools refuse to write
# (MARK_PROTECTED_SUBPATHS: state.db, sessions/, vault/, ...). Destroying them is recoverable only
# from backup, so destructive shell verbs on these targets prompt; reads and copies OUT stay clean.
_MARK_HOME_ROOT = r'(?:~/\.mark|(?:\$home|\$\{home\})/\.mark|(?:\$mark_home|\$\{mark_home\}))'
_PATH_WORD_END = r'["\']?(?=[\s"\'`;|&<>()]|$)'
# A store, its SQLite sidecars (state.db-wal) or a path inside a directory store (sessions/x.jsonl).
# Neighbours such as state.db.bak or sessions-old.tar are not stores (agent.file_safety agrees).
_MARK_STORE_FILE = (
    _MARK_HOME_ROOT + r'/(?:' + '|'.join(
        re.escape(sub) + (r'(?:-wal|-shm|-journal)?' if sub.endswith('.db') else r'(?:/[^\s"\'`;|&<>()]*)?')
        for sub in MARK_PROTECTED_SUBPATHS) + r')' + _PATH_WORD_END
)
# Overwrites inside credential directories must prompt (vault.key, MCP OAuth tokens, browser cookies).
# New session transcript files stay clean, as before; only the sessions/ root is an overwrite target.
_MARK_STORE_ROOT = (
    _MARK_HOME_ROOT + r'/(?:' + '|'.join(
        re.escape(sub) + (
            r'(?:-wal|-shm|-journal)?' if sub.endswith('.db')
            else r'/?' if sub == 'sessions' else r'(?:/[^\s"\'`;|&<>()]*)?'
        )
        for sub in MARK_PROTECTED_SUBPATHS) + r')' + _PATH_WORD_END
)
_MARK_HOME_BARE = rf'{_MARK_HOME_ROOT}/?\*?{_PATH_WORD_END}'
_MARK_STORE_PATH = rf'(?:{_MARK_STORE_FILE}|{_MARK_HOME_BARE})'
