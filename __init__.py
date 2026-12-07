"""Next Prompt — AI-generated follow-up suggestions for Hermes.

After each completed turn the plugin asks the host LLM for the short
follow-up the user will most likely send next (up to three when the agent
offered a choice) and keeps it per session until the user
uses it, dismisses it, or sends their own next message (``pre_llm_call``).
Suggestions live in ``store.py``'s SQLite file under the profile's
plugin-data dir: the desktop half reads them through
``dashboard/plugin_api.py``, which may run in another process, and they
survive screen switches and backend restarts.
"""

from collections import OrderedDict
import contextvars
import hashlib
import importlib.util
import json
import logging
import re
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict

logger = logging.getLogger(__name__)

_UI_PLATFORMS = frozenset({"", "desktop", "tui"})
_AUX_TASK = "next_prompt"

# ── state ────────────────────────────────────────────────────────────────

def _load_store():
    """``store.py``, loaded by path like ``plugin_api.py`` does, so both halves
    of one install share a single module object."""
    path = Path(__file__).resolve().with_name("store.py")
    # Keyed by the file's content too: a process that reloads the plugin after
    # an update must not keep the previous version's store module.
    key = str(path).encode("utf-8") + b"\0" + path.read_bytes()
    name = "next_prompt_store_" + hashlib.sha256(key).hexdigest()[:12]
    module = sys.modules.get(name)
    if module is None:
        spec = importlib.util.spec_from_file_location(name, path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        sys.modules[name] = module
    return module


store = _load_store()

# session_id → turn counter, bumped when the user sends a message. A
# generator launched for an older turn must not publish over a newer one.
# Per process is enough: a session's pre and post hooks run in the same one.
_turn_seq: Dict[str, int] = {}
_last_suggestion_time: Dict[str, float] = {}
_MAX_CACHED_TURNS = 50
_last_turns: "OrderedDict[str, tuple[str, str]]" = OrderedDict()
_lock = threading.Lock()
_llm_task = None
_ctx = None
# How often this process looks for a "generate suggestion" queued by a
# process without the hooks (store.request_regeneration), and says it is alive.
_REQUEST_POLL_SECONDS = 1.0
_ALIVE_EVERY_SECONDS = 5.0
_SYNTHETIC_USER_PREFIXES = (
    "[important: background process ",
    "[background process ",
    "[system: ",
    "[async delegation complete",
    "[async batch complete",
    "[your active task list was preserved across context compression]",
    "[session was just handed off",
)


def _get_settings() -> Dict[str, Any]:
    defaults = {"enabled": True, "max_context_messages": 4, "cooldown_seconds": 3}
    try:
        raw = (_ctx.settings if _ctx is not None else None) or {}
    except Exception:
        raw = {}
    return {k: raw.get(k, v) for k, v in defaults.items()}


# ── persistence ──────────────────────────────────────────────────────────

def _import_legacy_store(ctx) -> None:
    """0.3.0 kept suggestions in ``suggestions.json`` under ``ctx.state.data_dir``,
    a path the REST half cannot derive. Move what is still pending into the
    store once, then set the file aside so a dismissed one never comes back."""
    try:
        legacy = Path(ctx.state.data_dir) / "suggestions.json"
    except Exception:
        return
    if not legacy.is_file():
        return
    try:
        entries = json.loads(legacy.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        logger.warning("next-prompt: ignoring unreadable %s: %s", legacy, exc)
        entries = {}
    imported = store.import_legacy(entries) if isinstance(entries, dict) else 0
    try:
        legacy.replace(legacy.with_name("suggestions.json.migrated"))
    except OSError as exc:
        logger.warning("next-prompt: could not set %s aside: %s", legacy, exc)
        return
    logger.info("next-prompt: moved %d saved suggestion(s) to %s", imported, store.DB_FILE)


def clear_suggestion(session_id: str) -> None:
    """Drop a session's suggestion and failure note (used, dismissed, or superseded)."""
    store.clear(session_id)


def _classify_error(exc: BaseException) -> str:
    """Coarse failure kind for the UI. Never exposes the error text itself."""
    status = getattr(exc, "status_code", None) or getattr(getattr(exc, "response", None), "status_code", None)
    name = type(exc).__name__.lower()
    # Hermes raises AuxiliaryClientUnavailable when the task's provider has no
    # usable credentials (e.g. a subscription pool exhausted) and no
    # auxiliary.next_prompt.fallback_chain entry could take over.
    if "auxiliaryclientunavailable" in name:
        return "unavailable"
    if status in (401, 403) or "authentication" in name or "permissiondenied" in name:
        return "auth"
    if status == 429 or "ratelimit" in name:
        return "rate_limit"
    if "timeout" in name:
        return "timeout"
    return "other"


# ── suggestion generation ────────────────────────────────────────────────

_SYSTEM_PROMPT = """\
You predict the exact next message a user will send to their AI agent. It is \
shown as a one-click suggestion under the chat input: clicking it only puts \
the text in the input box, where the user can edit it before sending. A \
suggestion never sends anything, so a good guess saves the user from typing \
it and a wrong one costs nothing.

If the agent's last message asks the user something (a question, a choice, \
a yes/no offer, a request to try something and report back), write the \
user's most likely reply, in their own words, committed to ONE answer: pick \
the option the conversation favours or the agent recommends, answer yes to a \
proposal that matches what the user asked for, and include the requested \
detail when the conversation contains it. When the agent asked them to try \
something and report back, confirm they did it and give the most likely \
outcome; the user corrects it if it went differently.

When the agent asked several separate questions, answer every one, in the \
order asked, a short sentence each, in one message. If the agent numbered \
its questions, number the answers the same way, one per line ("1. ..." on \
the first line, "2. ..." on the next).

When the agent offers a real choice between distinct options (it names them \
and asks which one: two deploy targets, which task to tackle first), write \
one reply per option the user might pick, up to 3, one per line, each line \
starting with "- ": the option the conversation favours or the agent \
recommends first. Each line is a complete message the user could send on its \
own. Only list options the agent named. A yes/no offer, or a question with \
one obvious answer, still gets a single reply.

Otherwise suggest the natural next step: verify or test what was just done, \
apply it somewhere related, drill into a detail the agent surfaced, or move \
to the next pending item the agent mentioned.

Answer exactly NULL when:
- the exchange is closed socially (thanks, goodbye) with nothing left to act \
on; or
- the reply is mostly a detail only the user knows and the conversation does \
not contain (an email address, a password, a name): a guess would be wrong \
and a blank saves nothing.

Writing rules:
- Write in the language of the user's last message, whatever the language \
of the topic, the names in it, or these instructions.
- Each message short: under 80 characters, or about 50 per question when it \
answers several. Phrased the way the user writes to the agent: a reply to \
the agent's question, or a request (usually imperative).
- Each message ready to send as is: no brackets, blanks, placeholders or \
alternatives inside one message ("X / Y", "X or Y?"). Deleting the options \
that don't apply is as much work as typing the message.
- Specific to this conversation: use its names, files and numbers. Never \
generic ("Continue", "Tell me more", "Sounds good", "Thanks, looks good"): \
when the work is done, suggest how to verify, ship or extend it.
- Never ask for something the agent already did or already answered.
- Never include a password or other secret.
- Output only the suggestion (or the list of replies), or NULL. No quotes, \
labels or explanation.

Examples (the language always follows the user, never the example):
User: "Fix the parser crash" Agent: "Fixed the null check in parser.py; all 42 tests pass." -> Commit the parser.py fix
User: "Compare our two hosting plans" Agent: "Plan B is 30% cheaper but has half the bandwidth." -> How much bandwidth did we use last month?
User: "Resume las ventas de agosto" Agent: "312 pedidos; Monterrey cayó 18%." -> ¿Por qué cayeron las ventas en Monterrey?
User: "Deploy the site" Agent: "Build is ready. Staging first, or straight to production? I'd go staging." ->
- Deploy to staging first
- Go straight to production
User: "What's left?" Agent: "Three things are open: the login bug, the CSV export and the docs. Which one first?" ->
- Start with the login bug
- Do the CSV export first
- Update the docs first
User: "Email the report to the team" Agent: "Want me to attach the Q3 chart too?" -> Yes, attach the Q3 chart
User: "Fix the login bug" Agent: "Fixed in auth.py. Should I add a regression test? And deploy it to staging now?" -> Yes, add the test. Deploy to staging too
User: "Prepare the quote" Agent: "Two questions: 1. Keep the 10% discount? 2. Send it from your account or the shared inbox? I'd keep it and use yours." ->
1. Yes, keep the 10% discount
2. Send it from my account
User: "The export button does nothing" Agent: "Fixed. Restart the app and tell me if it works." -> Restarted it, and the export button works now
User: "Send the invoice" Agent: "I don't have the client's email. Which address?" -> NULL
User: "Perfect, thanks!" Agent: "Anytime!" -> NULL
"""

_LANGUAGE_REMINDER = (
    "Write the suggestion in the same language as the user's last message, even "
    "when the topic, places or names belong to another language: \"{sample}\""
)
_LANGUAGE_SAMPLE_CHARS = 200


# Any "[ASYNC ... COMPLETE" result Hermes injects as a user message (single delegation, fan-out
# batch, future variants): a pattern, so a new wording can't pass for the user's own voice.
_ASYNC_NOTICE = re.compile(r"^\[async [a-z ]*complete\b")


def _is_injected_notice(text: str) -> bool:
    """A user-role message Hermes wrote (background results, system notes), not the person."""
    head = text.lstrip().lower()
    return head.startswith(_SYNTHETIC_USER_PREFIXES) or bool(_ASYNC_NOTICE.match(head))


def _last_user_text(messages: list) -> str:
    """The person's last message, for the language rule. Injected notices are skipped: they are
    English whatever the user speaks, and quoting one turned a Spanish chat's pill English."""
    for msg in reversed(messages):
        if isinstance(msg, dict) and msg.get("role") == "user":
            text = _text_of(msg)
            if text and not _is_injected_notice(text):
                return text
    return ""


def _prompt_messages(context: str, last_user: str = "") -> list:
    """System prompt plus the conversation. The language rule is repeated
    last, quoting the user's own words: models otherwise drift to the topic's
    language (an English question about Mexico got Spanish suggestions)."""
    sample = " ".join(last_user.split())[:_LANGUAGE_SAMPLE_CHARS]
    tail = _LANGUAGE_REMINDER.format(sample=sample) if sample else "Write in the user's language."
    return [
        {"role": "system", "content": _SYSTEM_PROMPT},
        {"role": "user", "content": f"Recent conversation:\n\n{context}\n\n{tail}"},
    ]

# The newest messages are the ones that matter; a long reply's conclusion and
# closing question sit at its end, so keep more of the tail than the head.
_HEAD_CHARS = 300
_TAIL_CHARS = 900
_MAX_SUGGESTION_CHARS = 220
# A real choice gets one pill per option the agent offered, most likely first.
_MAX_OPTIONS = 3
_OPTION_MARKER = re.compile(r"^[-*•]\s+")
# Answers to questions the agent numbered: one message, one numbered line each.
_NUMBERED = re.compile(r"^(\d{1,2})[.)]\s+")
_MAX_ANSWERS = 6
_MAX_ANSWERS_CHARS = 480
_NULL_ANSWERS = frozenset({"NULL", "NONE", "N/A", "NO SUGGESTION"})
_LABELS = ("suggestion:", "suggested prompt:", "next prompt:", "prompt:", "sugerencia:", "user:", "[user]:")
_QUOTE_PAIRS = {'"': '"', "'": "'", "“": "”", "«": "»", "`": "`"}
# "[result]", "[works / fails]", "<email>", "___": the user would have to edit
# it before sending, which is as much work as typing it. Inline code spans that
# look like code (`arr[0]`, `List<str>`, `foo.bar()`) are stripped first so
# technical syntax survives while backtick-wrapped placeholders (`<email>`, `[name]`)
# are still caught.
_INLINE_CODE = re.compile(r"`[^`]+`")
_CODE_SPAN_HINT = re.compile(r"[.(]|::|->|[A-Za-z0-9](?:\[|<)")
_FILL_IN = re.compile(r"\[[^\]]*\]|<[^<>]+>|_{3,}")


def _text_of(msg: Dict[str, Any]) -> str:
    content = msg.get("content", "")
    if isinstance(content, list):
        content = " ".join(
            p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text"
        )
    return content.strip() if isinstance(content, str) else ""


def _clip(text: str) -> str:
    if len(text) <= _HEAD_CHARS + _TAIL_CHARS:
        return text
    return f"{text[:_HEAD_CHARS].rstrip()} … {text[-_TAIL_CHARS:].lstrip()}"


def _build_context(messages: list, max_messages: int) -> str:
    """The last few user requests and the agent's FINAL reply to each.

    ``conversation_history`` is dominated by tool traffic — tool results and
    the agent's narration between tool calls. Those are skipped: a turn is the
    user's message plus the last assistant text before the next user message.
    Without this the user's request often fell outside the window entirely.
    """
    exchanges: list = []  # [user_text, final_assistant_text]
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = msg.get("role")
        text = _text_of(msg)
        if role == "user" and text:
            exchanges.append([text, ""])
        elif role == "assistant" and text and exchanges:
            exchanges[-1][1] = text  # later assistant text supersedes narration
    keep = max(1, int(max_messages) // 2)
    parts = []
    for user_text, reply in exchanges[-keep:]:
        parts.append(f"[User]: {_clip(user_text)}")
        if reply:
            parts.append(f"[Agent]: {_clip(reply)}")
    return "\n\n".join(parts)


def _strip_code_spans(text: str) -> str:
    return _INLINE_CODE.sub(lambda m: "" if _CODE_SPAN_HINT.search(m.group(0)[1:-1]) else m.group(0), text)


def _clean_with_reason(text: str) -> tuple[str, str]:
    lines = [line.strip() for line in (text or "").splitlines() if line.strip()]
    if not lines:
        return "", "empty"
    text = lines[0]
    lowered = text.lower()
    for label in _LABELS:
        if lowered.startswith(label):
            text = text[len(label):].strip()
            break
    candidate = text
    if len(candidate) >= 2 and _QUOTE_PAIRS.get(candidate[0]) == candidate[-1]:
        candidate = candidate[1:-1].strip()
    if _FILL_IN.search(_strip_code_spans(candidate)):
        return "", "fill_in_placeholder"  # a blank to fill in or options to delete saves no typing
    text = text.strip("*_ ").strip()
    if len(text) >= 2 and _QUOTE_PAIRS.get(text[0]) == text[-1]:
        text = text[1:-1].strip()
    if not text:
        return "", "empty"
    if text.upper().rstrip(".!") in _NULL_ANSWERS or text.upper().startswith("NULL"):
        return "", "null_answer"
    if len(text) < 3:
        return "", "too_short"
    if len(text) > _MAX_SUGGESTION_CHARS:
        return "", "too_long"
    return text, ""


def _clean(text: str) -> str:
    cleaned, _ = _clean_with_reason(text)
    return cleaned


def _numbered_answers(lines: list) -> tuple[str, str]:
    """Numbered lines are ONE message answering the agent's numbered
    questions: each line is cleaned on its own and keeps its number. Any line
    that fails drops the whole message: an answer missing a question is wrong."""
    answers = []
    for line in lines[:_MAX_ANSWERS]:
        number = _NUMBERED.match(line).group(1)
        cleaned, reason = _clean_with_reason(_NUMBERED.sub("", line, count=1))
        if not cleaned:
            return "", reason
        answers.append(f"{number}. {cleaned}")
    message = "\n".join(answers)
    if len(message) > _MAX_ANSWERS_CHARS:
        return "", "too_long"
    return message, ""


def _parse_options(text: str) -> tuple[list, str]:
    """The replies to show, most likely first, or ``([], reason)``.

    Several replies only when the model wrote a bulleted list (every line
    marked "- ", "* " or "•"): a second unmarked line is an explanation the
    model added, never an option. Numbered lines ("1.", "2.") are a single
    reply answering the agent's numbered questions. Each option is cleaned
    like a single suggestion; one that fails is dropped on its own, and NULL
    first means no suggestion at all."""
    lines = [line.strip() for line in (text or "").splitlines() if line.strip()]
    if not lines:
        return [], "empty"
    if len(lines) > 1 and lines[0].endswith(":") and all(
        _OPTION_MARKER.match(line) or _NUMBERED.match(line) for line in lines[1:]
    ):
        lines = lines[1:]  # "Options:" / "Answers:" heading over the list
    if len(lines) > 1 and all(_NUMBERED.match(line) for line in lines):
        message, reason = _numbered_answers(lines)
        return ([message], "") if message else ([], reason)
    if len(lines) > 1 and all(_OPTION_MARKER.match(line) for line in lines):
        items = [_OPTION_MARKER.sub("", line, count=1) for line in lines]
    else:
        items = [_OPTION_MARKER.sub("", lines[0], count=1)]
    options: list = []
    seen: set = set()
    first_reason = ""
    for index, item in enumerate(items):
        cleaned, reason = _clean_with_reason(item)
        if index == 0 and reason == "null_answer":
            return [], reason
        if not cleaned:
            first_reason = first_reason or reason
            continue
        key = cleaned.casefold()
        if key not in seen:
            seen.add(key)
            options.append(cleaned)
        if len(options) == _MAX_OPTIONS:
            break
    if not options:
        return [], first_reason or "empty"
    return options, ""


def _generate_from_context(session_id: str, seq: int, context: str, last_user: str) -> None:
    if not context.strip():
        return
    try:
        llm = getattr(_ctx, "llm", None)
        if llm is None:
            return
        kwargs = {"task": _llm_task} if _llm_task else {}
        result = llm.complete(
            messages=_prompt_messages(context, last_user),
            max_tokens=200,
            temperature=0.3,
            purpose="next-prompt suggestion",
            **kwargs,
        )
        options, drop_reason = _parse_options(getattr(result, "text", ""))
    except Exception as exc:
        logger.warning("next-prompt: suggestion generation failed for %s", session_id, exc_info=True)
        with _lock:
            if _turn_seq.get(session_id, 0) == seq:
                store.put_failure(session_id, _classify_error(exc))
        return

    # Under the lock, so the user's next message (pre_llm_call) cannot slip
    # between the staleness check and the write.
    with _lock:
        if _turn_seq.get(session_id, 0) != seq:
            return  # the user already moved on; this suggestion is stale
        if not options:
            store.clear(session_id)
            logger.info("next-prompt: dropped suggestion for %s (reason=%s)", session_id, drop_reason)
            return
        suggestion = store.put_suggestion(session_id, options[0], options[1:])
        if suggestion is None:
            return
        _last_suggestion_time[session_id] = suggestion["timestamp"]
    logger.info("next-prompt: stored suggestion for session %s", session_id)


def _generate_suggestion(session_id: str, seq: int, messages: list, settings: dict) -> None:
    context = _build_context(messages, settings["max_context_messages"])
    _generate_from_context(session_id, seq, context, _last_user_text(messages))


def _cache_turn(session_id: str, context: str, last_user: str) -> None:
    if not context.strip():
        return
    _last_turns[session_id] = (context, last_user)
    _last_turns.move_to_end(session_id)
    while len(_last_turns) > _MAX_CACHED_TURNS:
        _last_turns.popitem(last=False)


def regenerate(session_id: str) -> bool:
    """Manually trigger suggestion generation from the session's last turn:
    this process's cache, else the copy in the store (it survives restarts)."""
    settings = _get_settings()
    if not session_id or not settings["enabled"]:
        return False
    with _lock:
        cached = _last_turns.get(session_id)
    if cached is None:
        cached = store.get_turn(session_id)
        if cached is None:
            return False
    context, last_user = cached
    with _lock:
        _cache_turn(session_id, context, last_user)
        seq = _turn_seq.get(session_id, 0) + 1
        _turn_seq[session_id] = seq
    _spawn(_generate_from_context, session_id, seq, context, last_user)
    return True


# ── hooks ────────────────────────────────────────────────────────────────

def _is_synthetic_turn(kwargs: dict) -> bool:
    user_msg = kwargs.get("user_message")
    return isinstance(user_msg, str) and user_msg.lstrip().lower().startswith(_SYNTHETIC_USER_PREFIXES)


# Surfaces that render the pill, as a session row's ``created_source``.
_UI_CREATED_SOURCES = frozenset({"desktop", "tui"})
_created_in_ui_cache: "OrderedDict[str, bool]" = OrderedDict()


def _read_created_source(session_id: str):
    """The session row's ``created_source`` in the calling profile's scope, or None for no row.
    Hermes >= 0.23.3: the storage interface the plugin guide names (``open_persistence_reader``,
    read-only: never creates, migrates or repairs the store). Older hosts only have the
    ``hermes_state`` compatibility module, which is deprecated and removed in v0.27.0."""
    try:
        from persistence_assembly import open_persistence_reader, profile_scope
    except ImportError:
        from hermes_state import SessionDB
        db = SessionDB(read_only=True)
        try:
            row = db.get_session(session_id)
        finally:
            db.close()
        return (row or {}).get("created_source")
    with open_persistence_reader(profile_scope().profile_dir) as store:
        record = store.sessions.get(session_id)
    return None if record is None else getattr(record, "created_source", None)


def _created_in_ui(session_id: str) -> bool:
    """True when the conversation was created on a surface that renders the pill (Desktop, TUI),
    even if it now runs on a messaging route (``/handoff telegram`` repoints the same row and keeps
    its ``created_source``; a compression child inherits it). Any failure means "no" (the old
    behaviour)."""
    with _lock:
        if session_id in _created_in_ui_cache:
            return _created_in_ui_cache[session_id]
    try:
        created_source = _read_created_source(session_id)
    except Exception:  # noqa: BLE001 — older host, plugin-host isolation, locked db
        logger.debug("next-prompt: created_source lookup failed for %s", session_id, exc_info=True)
        return False
    if not created_source:  # no row (yet): ask again next turn instead of caching a "no"
        return False
    found = str(created_source).strip().lower() in _UI_CREATED_SOURCES
    with _lock:
        _created_in_ui_cache[session_id] = found
        while len(_created_in_ui_cache) > 512:
            _created_in_ui_cache.popitem(last=False)
    return found


# Hooks expose no "a person sent this" field yet (MessageEvent.internal stays in the gateway). The
# turn's platform message id is the closest public signal: self-injected wakes carry none or reuse
# the route's last one, so only a NEW id per session counts as a person's message.
_last_message_id: "OrderedDict[str, str]" = OrderedDict()
_human_turns: "OrderedDict[str, bool]" = OrderedDict()


def _current_message_id() -> str:
    try:
        from gateway.session_context import get_session_env
        return str(get_session_env("HERMES_SESSION_MESSAGE_ID", "") or "")
    except Exception:  # noqa: BLE001 — no gateway in this process: cannot tell
        return ""


def _is_human_messaging_turn(session_id: str = "") -> bool:
    """True for a messaging turn a person sent (a message id this session has not seen yet)."""
    msg_id = _current_message_id()
    if not msg_id:
        return False
    with _lock:
        fresh = _last_message_id.get(session_id) != msg_id
        _last_message_id[session_id] = msg_id
        _last_message_id.move_to_end(session_id)
        while len(_last_message_id) > 512:
            _last_message_id.popitem(last=False)
    return fresh


def _note_turn(turn_id, human: bool) -> None:
    if not turn_id:
        return
    with _lock:
        _human_turns[str(turn_id)] = human
        while len(_human_turns) > 512:
            _human_turns.popitem(last=False)


def _turn_was_human(kwargs: dict, session_id: str) -> bool:
    """What ``pre_llm_call`` decided for this turn; without its turn id, ask again."""
    turn_id = kwargs.get("turn_id")
    with _lock:
        if turn_id and str(turn_id) in _human_turns:
            return _human_turns.pop(str(turn_id))
    return _is_human_messaging_turn(session_id)


def _renders_pill(kwargs: dict, session_id: str) -> bool:
    """Whether this turn belongs to a conversation someone reads in a surface with the pill."""
    if (kwargs.get("platform") or "") in _UI_PLATFORMS:
        return True
    return _turn_was_human(kwargs, session_id) and _created_in_ui(session_id)


def _on_pre_llm_call(**kwargs) -> None:
    """The user sent their own next message: any pending suggestion is moot."""
    session_id = kwargs.get("session_id") or ""
    if not session_id or _is_synthetic_turn(kwargs):
        return
    # On a messaging route only a person's message makes the pill moot; a background wake must not.
    if (kwargs.get("platform") or "") not in _UI_PLATFORMS:
        human = _is_human_messaging_turn(session_id)
        _note_turn(kwargs.get("turn_id"), human)
        if not human:
            return
    with _lock:
        _turn_seq[session_id] = _turn_seq.get(session_id, 0) + 1
        store.clear(session_id)


def _on_post_llm_call(**kwargs) -> None:
    """Fired once per completed turn (agent/turn_finalizer.py)."""
    settings = _get_settings()
    if not settings["enabled"]:
        return
    session_id = kwargs.get("session_id") or ""
    messages = kwargs.get("conversation_history") or []
    if not session_id or len(messages) < 2:
        return
    # Only conversations shown in a surface that renders the pill (including a Desktop chat handed
    # off to Telegram); other messaging and synthetic turns would spend a call nobody can see.
    if _is_synthetic_turn(kwargs) or not _renders_pill(kwargs, session_id):
        return
    context = _build_context(messages, settings["max_context_messages"])
    last_user = _last_user_text(messages)
    with _lock:
        _cache_turn(session_id, context, last_user)
        seq = _turn_seq.get(session_id, 0)
    store.put_turn(session_id, context, last_user)
    if time.time() - _last_suggestion_time.get(session_id, 0) < settings["cooldown_seconds"]:
        return
    # The worker must inherit this profile's secret/home scope, or ctx.llm
    # fails with UnscopedSecretError.
    _spawn(_generate_from_context, session_id, seq, context, last_user)


def _spawn(target, *args, name: str = "next-prompt") -> None:
    try:
        from agent.memory_provider import spawn_context_thread
    except ImportError:  # older hosts: same thing by hand
        ctx_copy = contextvars.copy_context()
        threading.Thread(target=ctx_copy.run, args=(target, *args), name=name, daemon=True).start()
        return
    spawn_context_thread(target, name=name, args=args).start()


# ── "generate suggestion" queued by another process ──────────────────────

def _serve_queued_requests(last_stamp):
    """One poll: regenerate what was queued since ``last_stamp``; returns the
    stamp to compare against next time."""
    stamp = store.request_stamp()
    if stamp is None or stamp == last_stamp:
        return last_stamp
    for session_id in store.claim_requests():
        regenerate(session_id)
    return stamp


def _request_loop(stop: threading.Event) -> None:
    """Serve "generate suggestion" for clients that cannot reach this process.

    On a backend without plugin RPC (a dashboard with no gateway session
    authority) the palette action can only reach the dashboard API, and that
    may run in another process (a plugin host) than these hooks. It queues
    the request in the store; this loop, in every process that runs the
    hooks, picks it up. Runs in the register() scope, so ctx.llm and the store
    resolve to this plugin's profile."""
    last_stamp = None
    last_alive = 0.0
    warned = False
    while True:
        try:
            now = time.time()
            if now - last_alive >= _ALIVE_EVERY_SECONDS:
                store.mark_worker_alive()
                last_alive = now
            last_stamp = _serve_queued_requests(last_stamp)
        except Exception:  # noqa: BLE001 — a bad poll must not end the loop
            # Once at warning level: a loop that can never poll (no profile
            # scope, unreadable store) must be visible in the log.
            logger.log(logging.DEBUG if warned else logging.WARNING,
                       "next-prompt: could not check for queued suggestions", exc_info=True)
            warned = True
        if stop.wait(_REQUEST_POLL_SECONDS):
            return


# ── registration ─────────────────────────────────────────────────────────

def register(ctx):
    global _ctx, _llm_task
    _ctx = ctx
    _import_legacy_store(ctx)  # register() runs in the owning profile's home scope
    # Own auxiliary slot: runs on the main model by default, but the user can
    # point `auxiliary.next_prompt` at a cheaper/faster model.
    try:
        ctx.register_auxiliary_task(
            _AUX_TASK,
            display_name="Next Prompt",
            description="Suggests the follow-up prompt shown under the composer.",
        )
        _llm_task = _AUX_TASK
    except (AttributeError, ValueError):
        _llm_task = None  # older host: plain main-model call
    ctx.register_hook("pre_llm_call", _on_pre_llm_call)
    ctx.register_hook("post_llm_call", _on_post_llm_call)
    store.set_regenerator(regenerate)
    # The palette's "generate suggestion" goes over the gateway's plugin RPC: the
    # gateway runs this handler wherever the plugin's hooks run, so it sees the
    # cached turn even when the dashboard API (/generate) lives in another
    # process (plugin host isolation, multi-profile gateways).
    register_rpc = getattr(ctx, "register_rpc", None)
    if callable(register_rpc):
        try:
            register_rpc("generate", _rpc_generate)
        except Exception:  # noqa: BLE001 — older host or rejected name: REST stays the fallback
            logger.debug("next-prompt: plugin RPC unavailable", exc_info=True)
    # Backends without plugin RPC: serve the REST route's queued requests.
    stop = threading.Event()
    on_unload = getattr(ctx, "on_unload", None)
    if callable(on_unload):
        try:
            on_unload(stop.set)
        except Exception:  # noqa: BLE001 — the loop is a daemon thread either way
            logger.debug("next-prompt: on_unload unavailable", exc_info=True)
    _spawn(_request_loop, stop, name="next-prompt-requests")
    logger.info("next-prompt: registered (%d saved suggestion(s) in %s)", store.count(), store.DB_FILE)


def _rpc_generate(params=None, *, session_id=None, **kwargs):
    """``plugin.next-prompt.generate``: regenerate from the session's last turn.

    The client names the Desktop's stored session id in ``params``; the gateway
    may also pass the session it resolved. Either one that has a cached turn wins."""
    candidates = []
    if isinstance(params, dict) and params.get("session_id"):
        candidates.append(str(params["session_id"]))
    if session_id and str(session_id) not in candidates:
        candidates.append(str(session_id))
    if not candidates:
        return {"ok": False, "started": False, "reason": "no_session"}
    for sid in candidates:
        if regenerate(sid):
            return {"ok": True, "started": True}
    return {"ok": False, "started": False, "reason": "no_turn"}
