"""OmniRoute Google Antigravity OAuth2 + Cloud Code Assist client for Mark Core (Anvaya.sh).

Replicates OmniRoute's verified Google Antigravity OAuth protocol:
- Native installed desktop OAuth2 authorization code & refresh-token exchange
  against https://accounts.google.com/o/oauth2/v2/auth & https://oauth2.googleapis.com/token
  (using OmniRoute's non-hanging Cloud Code scopes without 'openid').
- Post-exchange onboarding & GCP project discovery against
  https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist & onboardUser.
- Direct Cloud Code streaming inference via
  https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse
  (failover to https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse).
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

# OmniRoute public native-app OAuth2 credential sequence (decoded at runtime,
# matching OmniRoute open-sse/utils/publicCreds.ts; env vars override cleanly).
_PUBLIC_MASK = "omniroute-public-v1"
_ANTIGRAVITY_ID_BYTES = (
    94, 93, 89, 88, 66, 95, 67, 68, 83, 29, 69, 76, 83, 65, 29, 14, 69, 5, 66, 6, 3, 92, 1, 64, 94,
    25, 23, 23, 72, 66, 70, 87, 26, 29, 12, 65, 25, 91, 7, 89, 9, 93, 66, 92, 16, 4, 75, 76, 0, 5,
    17, 66, 14, 12, 66, 17, 93, 10, 24, 29, 12, 0, 12, 26, 26, 17, 72, 30, 1, 76, 15, 6, 14,
)
_ANTIGRAVITY_ALT_BYTES = (
    40, 34, 45, 58, 34, 55, 88, 63, 80, 21, 54, 34, 48, 88, 81, 85, 97, 18, 125, 37, 92, 3, 37, 48,
    87, 6, 44, 38, 25, 10, 67, 19, 40, 40, 5,
)

AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
USERINFO_URL = "https://www.googleapis.com/oauth2/v1/userinfo?alt=json"

GENERATION_BASE_URLS = (
    "https://daily-cloudcode-pa.googleapis.com",
    "https://cloudcode-pa.googleapis.com",
)
BOOTSTRAP_BASE_URLS = (
    "https://cloudcode-pa.googleapis.com",
)
DISCOVERY_BASE_URLS = (
    "https://daily-cloudcode-pa.googleapis.com",
    "https://cloudcode-pa.googleapis.com",
    "https://daily-cloudcode-pa.sandbox.googleapis.com",
)

SCOPES = (
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/experimentsandconfigs",
)

ANTIGRAVITY_IDE_VERSION = "2.5.5"
ANTIGRAVITY_IDE_NODE_UA = f"antigravity/{ANTIGRAVITY_IDE_VERSION} darwin/arm64 google-api-nodejs-client/10.3.0"
ANTIGRAVITY_IDE_CONTENT_UA = f"antigravity/ide/{ANTIGRAVITY_IDE_VERSION} darwin/arm64"
ANTIGRAVITY_X_GOOG_API_CLIENT = "gl-node/22.21.1"

MODEL_ALIASES = {
    "gemini-3.7-flash": "gemini-3.7-flash-tiered",
    "gemini-3.7-flash-high": "gemini-3.7-flash-tiered",
    "gemini-3.7-flash-medium": "gemini-3.7-flash-tiered",
    "gemini-3.7-flash-low": "gemini-3.7-flash-tiered",
    "gemini-3.8-flash": "gemini-3.8-flash-high",
    "gemini-3.8-flash-tiered": "gemini-3.8-flash-high",
    "gemini-4-argon": "gemini-4-argon-medium",
    "gemini-3.1-pro-high": "gemini-pro-agent",
    "gemini-claude-sonnet-4-5": "claude-sonnet-4-6",
    "gemini-claude-sonnet-4-5-thinking": "claude-sonnet-4-6",
    "gemini-claude-opus-4-5-thinking": "claude-opus-4-6-thinking",
}

_PENDING_STATES: dict[str, dict[str, Any]] = {}


def _unmask_cred(seq: tuple[int, ...]) -> str:
    return "".join(chr(b ^ ord(_PUBLIC_MASK[i % len(_PUBLIC_MASK)])) for i, b in enumerate(seq))


def get_oauth_client() -> tuple[str, str]:
    cid = os.environ.get("ANTIGRAVITY_OAUTH_CLIENT_ID", "").strip() or _unmask_cred(_ANTIGRAVITY_ID_BYTES)
    csec = os.environ.get("ANTIGRAVITY_OAUTH_CLIENT_SECRET", "").strip() or _unmask_cred(_ANTIGRAVITY_ALT_BYTES)
    return cid, csec


def get_mark_home() -> Path:
    custom = os.environ.get("MARK_HOME", "").strip()
    return Path(custom).expanduser() if custom else (Path.home() / ".mark")


def get_oauth_store_path() -> Path:
    return get_mark_home() / "antigravity-oauth.json"


def _load_stored_creds() -> dict[str, Any] | None:
    p = get_oauth_store_path()
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _save_stored_creds(data: dict[str, Any]) -> None:
    p = get_oauth_store_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(p, 0o600)
    except OSError:
        pass


def clear_stored_creds() -> None:
    p = get_oauth_store_path()
    if p.exists():
        p.unlink()


def _http_json(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body_bytes: bytes | None = None,
    timeout: float = 12.0,
) -> tuple[int, dict[str, Any]]:
    req = urllib.request.Request(url, data=body_bytes, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = {"error": raw[:400]}
        return err.code, parsed


def start_oauth_flow(redirect_uri: str) -> dict[str, Any]:
    client_id, _ = get_oauth_client()
    state = secrets.token_urlsafe(24)
    _PENDING_STATES[state] = {
        "redirectUri": redirect_uri,
        "createdAt": int(time.time()),
    }
    # Purge expired states (>15 min)
    cutoff = int(time.time()) - 900
    for k in [k for k, v in list(_PENDING_STATES.items()) if v.get("createdAt", 0) < cutoff]:
        _PENDING_STATES.pop(k, None)

    params = urllib.parse.urlencode({
        "client_id": client_id,
        "response_type": "code",
        "redirect_uri": redirect_uri,
        "scope": " ".join(SCOPES),
        "state": state,
        "access_type": "offline",
        "prompt": "consent",
    })
    return {
        "ok": True,
        "authUrl": f"{AUTHORIZE_URL}?{params}",
        "state": state,
        "redirectUri": redirect_uri,
        "method": "omniroute-antigravity-oauth",
    }


def _platform_enum() -> int:
    plat = os.uname().sysname.lower() if hasattr(os, "uname") else "linux"
    mach = os.uname().machine.lower() if hasattr(os, "uname") else "x86_64"
    if plat == "darwin":
        return 2 if "arm" in mach or "aarch" in mach else 1
    if plat == "linux":
        return 4 if "arm" in mach or "aarch" in mach else 3
    return 3


def _content_headers(access_token: str) -> dict[str, str]:
    return {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {access_token}",
        "User-Agent": ANTIGRAVITY_IDE_CONTENT_UA,
    }


def _ide_node_headers(access_token: str) -> dict[str, str]:
    return {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {access_token}",
        "User-Agent": ANTIGRAVITY_IDE_NODE_UA,
        "X-Goog-Api-Client": ANTIGRAVITY_X_GOOG_API_CLIENT,
    }


def _extract_project_id(data: dict[str, Any]) -> str:
    proj = data.get("cloudaicompanionProject")
    if isinstance(proj, str):
        return proj.strip()
    if isinstance(proj, dict) and isinstance(proj.get("id"), str):
        return proj["id"].strip()
    return ""


def _extract_tier_id(data: dict[str, Any]) -> str:
    allowed = data.get("allowedTiers")
    if isinstance(allowed, list):
        for t in allowed:
            if isinstance(t, dict) and t.get("isDefault") and t.get("id"):
                return str(t["id"])
        for t in allowed:
            if isinstance(t, dict) and t.get("id"):
                return str(t["id"])
    cur = data.get("currentTier")
    if isinstance(cur, dict) and cur.get("id"):
        return str(cur["id"])
    return "legacy-tier"


def discover_project_and_onboard(access_token: str) -> dict[str, str]:
    email = ""
    st, uinfo = _http_json(
        USERINFO_URL,
        headers={"Authorization": f"Bearer {access_token}"},
        timeout=8.0,
    )
    if st == 200 and isinstance(uinfo.get("email"), str):
        email = uinfo["email"].strip()

    headers = _ide_node_headers(access_token)
    metadata = {"ideType": 9, "platform": _platform_enum(), "pluginType": 2}
    project_id = ""
    tier_id = "legacy-tier"

    for base in BOOTSTRAP_BASE_URLS:
        st_load, load_data = _http_json(
            f"{base}/v1internal:loadCodeAssist",
            method="POST",
            headers=headers,
            body_bytes=json.dumps({"metadata": metadata}).encode("utf-8"),
            timeout=8.0,
        )
        if st_load == 200:
            project_id = _extract_project_id(load_data)
            tier_id = _extract_tier_id(load_data)
            break
        # Retry with bare string IDE metadata matching agy CLI path
        st_cli, cli_data = _http_json(
            f"{base}/v1internal:loadCodeAssist",
            method="POST",
            headers=_content_headers(access_token),
            body_bytes=json.dumps({"metadata": {"ideType": "ANTIGRAVITY"}}).encode("utf-8"),
            timeout=8.0,
        )
        if st_cli == 200:
            project_id = _extract_project_id(cli_data)
            tier_id = _extract_tier_id(cli_data)
            break

    if not project_id:
        for base in BOOTSTRAP_BASE_URLS:
            st_onb, onb_data = _http_json(
                f"{base}/v1internal:onboardUser",
                method="POST",
                headers=headers,
                body_bytes=json.dumps({"tier_id": tier_id, "metadata": metadata}).encode("utf-8"),
                timeout=8.0,
            )
            if st_onb == 200:
                resp_obj = onb_data.get("response") if isinstance(onb_data.get("response"), dict) else onb_data
                if isinstance(resp_obj, dict):
                    project_id = _extract_project_id(resp_obj)
                if project_id:
                    break

    return {"email": email, "projectId": project_id, "tierId": tier_id}


def exchange_code(code: str, redirect_uri: str | None = None, state: str | None = None) -> dict[str, Any]:
    client_id, client_secret = get_oauth_client()
    resolved_redirect = redirect_uri
    if not resolved_redirect and state and state in _PENDING_STATES:
        resolved_redirect = str(_PENDING_STATES[state].get("redirectUri") or "")
    if not resolved_redirect:
        raise RuntimeError("redirectUri is required for Antigravity OAuth token exchange")

    form = {
        "grant_type": "authorization_code",
        "client_id": client_id,
        "code": code.strip(),
        "redirect_uri": resolved_redirect,
    }
    if client_secret:
        form["client_secret"] = client_secret

    status, tok = _http_json(
        TOKEN_URL,
        method="POST",
        headers={
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
            "User-Agent": ANTIGRAVITY_IDE_NODE_UA,
        },
        body_bytes=urllib.parse.urlencode(form).encode("utf-8"),
        timeout=12.0,
    )
    if status != 200 or not tok.get("access_token"):
        raise RuntimeError(f"Google OAuth code exchange failed ({status}): {json.dumps(tok)[:300]}")

    access_token = str(tok["access_token"])
    refresh_token = str(tok.get("refresh_token") or "")
    expires_in = int(tok.get("expires_in") or 3599)
    meta = discover_project_and_onboard(access_token)

    record = {
        "access_token": access_token,
        "refresh_token": refresh_token,
        "expires_at": int(time.time()) + expires_in,
        "scope": str(tok.get("scope") or " ".join(SCOPES)),
        "email": meta["email"],
        "project_id": meta["projectId"],
        "tier_id": meta["tierId"],
        "method": "omniroute-antigravity-oauth",
        "updated_at": int(time.time()),
    }
    _save_stored_creds(record)
    return get_oauth_status()


def refresh_access_token(refresh_token: str | None = None) -> dict[str, Any]:
    existing = _load_stored_creds() or {}
    rt = (refresh_token or existing.get("refresh_token") or "").strip()
    if not rt:
        raise RuntimeError("Missing Antigravity refresh_token")
    client_id, client_secret = get_oauth_client()
    form = {
        "grant_type": "refresh_token",
        "client_id": client_id,
        "refresh_token": rt,
    }
    if client_secret:
        form["client_secret"] = client_secret

    status, tok = _http_json(
        TOKEN_URL,
        method="POST",
        headers={
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
            "User-Agent": ANTIGRAVITY_IDE_NODE_UA,
        },
        body_bytes=urllib.parse.urlencode(form).encode("utf-8"),
        timeout=12.0,
    )
    if status != 200 or not tok.get("access_token"):
        raise RuntimeError(f"Google OAuth token refresh failed ({status}): {json.dumps(tok)[:300]}")

    access_token = str(tok["access_token"])
    expires_in = int(tok.get("expires_in") or 3599)
    project_id = str(existing.get("project_id") or "")
    email = str(existing.get("email") or "")
    tier_id = str(existing.get("tier_id") or "legacy-tier")
    if not project_id or not email:
        meta = discover_project_and_onboard(access_token)
        project_id = project_id or meta["projectId"]
        email = email or meta["email"]
        tier_id = meta["tierId"] or tier_id

    updated = {
        "access_token": access_token,
        "refresh_token": str(tok.get("refresh_token") or rt),
        "expires_at": int(time.time()) + expires_in,
        "scope": str(tok.get("scope") or existing.get("scope") or " ".join(SCOPES)),
        "email": email,
        "project_id": project_id,
        "tier_id": tier_id,
        "method": "omniroute-antigravity-oauth",
        "updated_at": int(time.time()),
    }
    _save_stored_creds(updated)
    return updated


def import_credentials(raw_input: str, default_redirect_uri: str | None = None) -> dict[str, Any]:
    raw = (raw_input or "").strip()
    if not raw:
        raise RuntimeError("Callback URL, refresh token, or credential JSON is required")

    if raw.startswith(("http://", "https://")) and "code=" in raw:
        parsed = urllib.parse.urlparse(raw)
        qs = urllib.parse.parse_qs(parsed.query)
        code = (qs.get("code") or [""])[0]
        state = (qs.get("state") or [""])[0]
        cb_redirect = f"{parsed.scheme}://{parsed.netloc}{parsed.path}"
        return exchange_code(code, redirect_uri=default_redirect_uri or cb_redirect, state=state or None)

    if raw.startswith("{"):
        doc = json.loads(raw)
        tok = doc.get("token") if isinstance(doc.get("token"), dict) else doc
        rt = str(tok.get("refresh_token") or "").strip()
        if rt:
            existing = _load_stored_creds() or {}
            if doc.get("project_id"):
                existing["project_id"] = str(doc["project_id"])
                _save_stored_creds(existing)
            refresh_access_token(rt)
            return get_oauth_status()
        raise RuntimeError("JSON credential object does not contain a refresh_token")

    # Treat as bare refresh token
    refresh_access_token(raw)
    return get_oauth_status()


def get_valid_credentials() -> dict[str, Any] | None:
    creds = _load_stored_creds()
    if not creds:
        return None
    expires_at = int(creds.get("expires_at") or 0)
    if creds.get("access_token") and expires_at > int(time.time()) + 90:
        return creds
    if creds.get("refresh_token"):
        try:
            return refresh_access_token(str(creds["refresh_token"]))
        except Exception as exc:
            logger.warning("Antigravity token refresh failed: %s", exc)
            return creds if creds.get("access_token") else None
    return creds if creds.get("access_token") else None


def get_oauth_status() -> dict[str, Any]:
    creds = get_valid_credentials()
    if not creds:
        return {
            "connected": False,
            "method": "omniroute-antigravity-oauth",
            "storePath": str(get_oauth_store_path()),
        }
    return {
        "connected": bool(creds.get("access_token")),
        "email": creds.get("email") or None,
        "projectId": creds.get("project_id") or None,
        "tierId": creds.get("tier_id") or None,
        "expiresAt": creds.get("expires_at"),
        "hasRefreshToken": bool(creds.get("refresh_token")),
        "method": "omniroute-antigravity-oauth",
        "storePath": str(get_oauth_store_path()),
    }


def _sanitize_gemini_schema(schema: Any) -> dict[str, Any]:
    if not isinstance(schema, dict):
        return {"type": "object", "properties": {}}
    out: dict[str, Any] = {}
    for k, v in schema.items():
        if k in {"$schema", "additionalProperties", "$defs", "definitions", "default", "examples"}:
            continue
        if k == "properties" and isinstance(v, dict):
            out["properties"] = {pk: _sanitize_gemini_schema(pv) if isinstance(pv, dict) else pv for pk, pv in v.items()}
        elif k == "items" and isinstance(v, dict):
            out["items"] = _sanitize_gemini_schema(v)
        elif k in {"anyOf", "oneOf", "allOf"} and isinstance(v, list):
            # Pick first non-null branch cleanly for Cloud Code validation
            non_null = [b for b in v if not (isinstance(b, dict) and b.get("type") == "null")]
            if non_null and isinstance(non_null[0], dict):
                out.update(_sanitize_gemini_schema(non_null[0]))
        else:
            out[k] = v
    if "type" not in out and "properties" in out:
        out["type"] = "object"
    return out


def _convert_openai_to_cloudcode(
    *,
    messages: list[dict[str, Any]],
    model: str,
    project_id: str,
    account_key: str,
    tools: list[dict[str, Any]] | None = None,
    temperature: float | None = None,
    max_tokens: int | None = None,
) -> dict[str, Any]:
    upstream_model = MODEL_ALIASES.get(model, model)
    sys_parts: list[dict[str, str]] = []
    contents: list[dict[str, Any]] = []
    call_id_to_name: dict[str, str] = {}

    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").lower()
        raw_content = msg.get("content")
        text = ""
        if isinstance(raw_content, str):
            text = raw_content
        elif isinstance(raw_content, list):
            chunks = [str(p.get("text") or "") for p in raw_content if isinstance(p, dict) and p.get("type") == "text"]
            text = "\n".join(c for c in chunks if c)

        if role == "system":
            if text.strip():
                sys_parts.append({"text": text.strip()})
            continue

        if role == "assistant":
            parts: list[dict[str, Any]] = []
            if text:
                parts.append({"text": text})
            for tc in msg.get("tool_calls") or []:
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function") or {}
                name = str(fn.get("name") or "").strip()
                if not name:
                    continue
                tc_id = str(tc.get("id") or "")
                if tc_id:
                    call_id_to_name[tc_id] = name
                raw_args = fn.get("arguments")
                try:
                    args = json.loads(raw_args) if isinstance(raw_args, str) else (raw_args or {})
                except Exception:
                    args = {}
                parts.append({
                    "functionCall": {"name": name, "args": args if isinstance(args, dict) else {}},
                    "thoughtSignature": "skip_thought_signature_validator",
                })
            if parts:
                contents.append({"role": "model", "parts": parts})
            continue

        if role == "tool":
            tc_id = str(msg.get("tool_call_id") or "")
            fn_name = str(msg.get("name") or call_id_to_name.get(tc_id) or "tool").strip()
            contents.append({
                "role": "user",
                "parts": [{
                    "functionResponse": {
                        "name": fn_name,
                        "response": {"result": text},
                    }
                }],
            })
            continue

        # Default user turn
        if text:
            contents.append({"role": "user", "parts": [{"text": text}]})

    # Merge adjacent same-role turns cleanly
    merged: list[dict[str, Any]] = []
    for c in contents:
        if merged and merged[-1]["role"] == c["role"]:
            merged[-1]["parts"].extend(c["parts"])
        else:
            merged.append(c)

    if merged and merged[-1]["role"] == "model":
        merged = merged[:-1] or merged
    if not merged:
        merged = [{"role": "user", "parts": [{"text": "Continue."}]}]

    gen_cfg: dict[str, Any] = {
        "maxOutputTokens": max_tokens if max_tokens and max_tokens > 0 else 8192,
    }
    if temperature is not None:
        gen_cfg["temperature"] = float(temperature)

    inner_req: dict[str, Any] = {
        "contents": merged,
        "generationConfig": gen_cfg,
        "sessionId": str(abs(hash(account_key or "mark")) % 9_000_000_000),
    }
    if sys_parts:
        inner_req["systemInstruction"] = {"role": "user", "parts": sys_parts}

    if tools:
        fn_decls = []
        for t in tools[:64]:
            fn = t.get("function") if isinstance(t, dict) else None
            if not isinstance(fn, dict) or not fn.get("name"):
                continue
            params = _sanitize_gemini_schema(fn.get("parameters"))
            if "type" not in params:
                params["type"] = "object"
                params.setdefault("properties", {})
            fn_decls.append({
                "name": str(fn["name"])[:64],
                "description": str(fn.get("description") or "")[:500],
                "parameters": params,
            })
        if fn_decls:
            inner_req["tools"] = [{"functionDeclarations": fn_decls}]
            inner_req["toolConfig"] = {"functionCallingConfig": {"mode": "VALIDATED"}}

    agent_id = uuid.uuid4()
    traj_id = uuid.uuid4()
    is_claude = "claude" in upstream_model.lower()
    inner_req["labels"] = {
        "last_step_index": "1",
        "trajectory_id": str(traj_id),
        "used_claude": str(is_claude).lower(),
        "used_claude_conservative": str(is_claude).lower(),
    }

    return {
        "project": project_id,
        "requestId": f"agent/{agent_id}/{int(time.time() * 1000)}/{traj_id}/2",
        "request": inner_req,
        "model": upstream_model,
        "userAgent": "antigravity",
        "requestType": "agent",
    }


def _parse_sse_events(raw_sse: str) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for ev in _iter_sse_lines(raw_sse.splitlines()):
        if ev.get("type") == "done":
            out = ev["completion"]
    return out


def _iter_sse_lines(lines: Any):
    text_parts: list[str] = []
    tool_calls: list[dict[str, Any]] = []
    finish_reason = "stop"
    usage: dict[str, int] = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}

    for raw_line in lines:
        if isinstance(raw_line, bytes):
            raw_line = raw_line.decode("utf-8", errors="replace")
        line = raw_line.strip()
        if not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if not payload or payload == "[DONE]":
            continue
        try:
            obj = json.loads(payload)
        except Exception:
            continue
        resp_obj = obj.get("response") if isinstance(obj.get("response"), dict) else obj
        cands = resp_obj.get("candidates") if isinstance(resp_obj, dict) else None
        if isinstance(cands, list) and cands:
            c0 = cands[0]
            content = c0.get("content") or {}
            for part in content.get("parts") or []:
                if not isinstance(part, dict):
                    continue
                fc = part.get("functionCall")
                if isinstance(fc, dict) and fc.get("name"):
                    tc_id = str(fc.get("id") or f"call_{uuid.uuid4().hex[:12]}")
                    tool_calls.append({
                        "id": tc_id,
                        "type": "function",
                        "function": {
                            "name": str(fc["name"]),
                            "arguments": json.dumps(fc.get("args") or {}, ensure_ascii=False),
                        },
                    })
                    finish_reason = "tool_calls"
                    continue
                if isinstance(part.get("text"), str) and not part.get("thought"):
                    delta = part["text"]
                    if delta:
                        text_parts.append(delta)
                        yield {"type": "delta", "text": delta}
            if c0.get("finishReason") and not tool_calls:
                fr = str(c0["finishReason"]).lower()
                finish_reason = "length" if "max_tokens" in fr else "stop"

        um = resp_obj.get("usageMetadata") if isinstance(resp_obj, dict) else None
        if isinstance(um, dict):
            pt = int(um.get("promptTokenCount") or 0)
            ct = int(um.get("candidatesTokenCount") or 0) + int(um.get("thoughtsTokenCount") or 0)
            tt = int(um.get("totalTokenCount") or (pt + ct))
            usage = {"prompt_tokens": pt, "completion_tokens": ct, "total_tokens": tt}

    msg_obj: dict[str, Any] = {
        "role": "assistant",
        "content": "".join(text_parts).strip() or (None if tool_calls else ""),
    }
    if tool_calls:
        msg_obj["tool_calls"] = tool_calls

    yield {
        "type": "done",
        "completion": {
            "id": f"chatcmpl-{uuid.uuid4().hex[:16]}",
            "object": "chat.completion",
            "created": int(time.time()),
            "choices": [{
                "index": 0,
                "message": msg_obj,
                "finish_reason": finish_reason,
            }],
            "usage": usage,
        },
    }


def iter_generate_content(
    *,
    messages: list[dict[str, Any]],
    model: str,
    tools: list[dict[str, Any]] | None = None,
    temperature: float | None = None,
    max_tokens: int | None = None,
):
    creds = get_valid_credentials()
    if not creds or not creds.get("access_token"):
        raise RuntimeError("No active Google Antigravity OAuth credentials connected")

    project_id = str(creds.get("project_id") or "").strip()
    if not project_id:
        meta = discover_project_and_onboard(str(creds["access_token"]))
        project_id = meta.get("projectId") or ""
        if project_id:
            creds["project_id"] = project_id
            _save_stored_creds(creds)

    envelope = _convert_openai_to_cloudcode(
        messages=messages,
        model=model,
        project_id=project_id,
        account_key=str(creds.get("email") or "mark"),
        tools=tools,
        temperature=temperature,
        max_tokens=max_tokens,
    )
    body = json.dumps(envelope, ensure_ascii=False).encode("utf-8")
    last_err = ""

    for base_url in GENERATION_BASE_URLS:
        url = f"{base_url}/v1internal:streamGenerateContent?alt=sse"
        headers = {
            "Authorization": f"Bearer {creds['access_token']}",
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
            "User-Agent": ANTIGRAVITY_IDE_CONTENT_UA,
        }
        for attempt in range(2):
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=65.0) as resp:
                    for ev in _iter_sse_lines(resp):
                        if ev.get("type") == "done":
                            ev["completion"]["model"] = model
                        yield ev
                    return
            except urllib.error.HTTPError as err:
                raw_err = err.read().decode("utf-8", errors="replace")
                last_err = f"{url} -> HTTP {err.code}: {raw_err[:300]}"
                if attempt == 0 and err.code == 401 and creds.get("refresh_token"):
                    creds = refresh_access_token(str(creds["refresh_token"]))
                    headers["Authorization"] = f"Bearer {creds['access_token']}"
                    continue
                break
            except Exception as exc:
                last_err = f"{url} -> {exc}"
                break

    raise RuntimeError(f"Antigravity Cloud Code upstream error: {last_err}")


def stream_generate_content(
    *,
    messages: list[dict[str, Any]],
    model: str,
    tools: list[dict[str, Any]] | None = None,
    temperature: float | None = None,
    max_tokens: int | None = None,
) -> dict[str, Any]:
    for ev in iter_generate_content(
        messages=messages,
        model=model,
        tools=tools,
        temperature=temperature,
        max_tokens=max_tokens,
    ):
        if ev.get("type") == "done":
            return ev["completion"]
    raise RuntimeError("Antigravity Cloud Code stream ended without completion")
