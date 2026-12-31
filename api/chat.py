import os
import sys
import json
import time
import httpx
from fastapi import FastAPI
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

# Import shared prompt — with fallback for Vercel serverless
try:
    sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
    from backend.prompts import SYSTEM_PROMPT
except ImportError:
    # Fallback: read directly from file (Vercel deploys full repo)
    _prompt_path = os.path.join(os.path.dirname(__file__), "..", "backend", "prompts.py")
    if os.path.exists(_prompt_path):
        _ns = {}
        exec(open(_prompt_path).read(), _ns)
        SYSTEM_PROMPT = _ns["SYSTEM_PROMPT"]
    else:
        SYSTEM_PROMPT = "You are Ocular AI, a personal document assistant. Answer based solely on the provided sources. Cite filenames like [filename.ext]. Keep answers concise using markdown."

app = FastAPI()

# Both providers expose OpenAI-compatible endpoints.
GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"

# Tried in order until one answers: (name, url, API key env var, model, extra params).
# GPT-OSS is last because it tends to answer with wide tables that don't suit the chat panel.
PROVIDERS = [
    ("Gemini 3.5 Flash-Lite", GEMINI_URL, "GEMINI_API_KEY", "gemini-3.5-flash-lite", {}),
    ("Gemini 2.5 Flash", GEMINI_URL, "GEMINI_API_KEY", "gemini-2.5-flash", {}),
    ("Groq Qwen 27B", GROQ_URL, "GROQ_API_KEY", "qwen/qwen3.8-27b", {}),
    ("Groq GPT-OSS 120B", GROQ_URL, "GROQ_API_KEY", "openai/gpt-oss-120b", {"reasoning_effort": "low"}),
]

BUSY_MESSAGE = "Ocular AI is getting a lot of requests right now. Please try again in a minute."
FAILED_MESSAGE = "Ocular AI couldn't get an answer right now. Please try again in a moment."


class ChatSource(BaseModel):
    filename: str
    filepath: str
    content: str


class ChatRequest(BaseModel):
    question: str
    sources: list[ChatSource] = []
    broad: bool = False
    total_files: int = 0
    history: list[dict] = []


# The browser picks the files and passages, since only it has the full text.
# These limits just keep a request inside the providers' free-tier token quotas.
MAX_SOURCES = 30
MAX_SOURCE_CHARS = 4000
MAX_TOTAL_CHARS = 13000


def _limit_sources(sources):
    limited, total = [], 0
    for s in sources[:MAX_SOURCES]:
        content = s["content"][:min(MAX_SOURCE_CHARS, MAX_TOTAL_CHARS - total)]
        if not content:
            break
        total += len(content)
        limited.append({**s, "content": content})
    return limited


def build_context(question, sources, broad=False, total_files=0):
    context_parts = []
    for i, src in enumerate(sources, 1):
        context_parts.append(f"--- Source {i}: {src['filename']} ---\n{src['content']}\n")
    context_block = "\n".join(context_parts)

    note = ""
    if broad:
        note = "\nThis is a question about the whole collection. The sources above show the beginning of each file. Cover all of them, grouping related files together.\n"
        if total_files > len(sources):
            note += f"They are a sample of {len(sources)} out of {total_files} files. Start your answer by telling the user it is based on {len(sources)} of their {total_files} files.\n"
    return f"""== DOCUMENT SOURCES ==
{context_block}
== END SOURCES ==
{note}
User question: {question}"""


def _try_provider(url, api_key, model, messages, extra=None, timeout=9.0):
    """Attempt to stream from an OpenAI-compatible provider.

    Yields tuples: ('ratelimit', None) if 429, ('error', msg) on other errors,
    ('token', text) for each streamed content chunk, ('done', None) on completion.
    """
    try:
        with httpx.stream(
            "POST",
            url,
            json={"model": model, "stream": True, "messages": messages, **(extra or {})},
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            timeout=timeout,
        ) as response:
            if response.status_code == 429:
                response.read()
                yield ("ratelimit", None)
                return
            # 503 is transient overload — treat like rate-limit so chain falls over to next provider
            if response.status_code == 503:
                response.read()
                yield ("ratelimit", None)
                return
            if response.status_code != 200:
                response.read()
                yield ("error", f"API error: {response.status_code}")
                return

            tokens_received = 0
            for line in response.iter_lines():
                if not line.startswith("data: "):
                    continue
                data = line[6:]
                if data.strip() == "[DONE]":
                    break
                try:
                    chunk = json.loads(data)
                    if chunk.get("error"):
                        err = chunk["error"]
                        yield ("error", err.get("message") or str(err))
                        return
                    delta = chunk.get("choices", [{}])[0].get("delta", {})
                    text = delta.get("content", "")
                    if text:
                        tokens_received += 1
                        yield ("token", text)
                except (json.JSONDecodeError, IndexError, KeyError):
                    continue

            if tokens_received == 0:
                yield ("error", "empty_response")
                return
            yield ("done", None)
    except Exception as e:
        msg = str(e)
        if "429" in msg or "quota" in msg.lower():
            yield ("ratelimit", None)
        else:
            yield ("error", msg)


def stream_response(question, sources, history=None, broad=False, total_files=0):
    providers = []
    for name, url, key_var, model, extra in PROVIDERS:
        key = os.getenv(key_var, "").strip()
        if key:
            providers.append((name, url, key, model, extra))
    if not providers:
        yield f"event: error\ndata: {json.dumps({'message': 'Ocular AI is not configured yet.'})}\n\n"
        return

    if not sources:
        yield f"event: error\ndata: {json.dumps({'message': 'No relevant documents found. Index some files first.'})}\n\n"
        return

    sources = _limit_sources(sources)

    source_list = [{"filename": s["filename"], "filepath": s["filepath"]} for s in sources]
    yield f"event: sources\ndata: {json.dumps(source_list)}\n\n"

    user_content = build_context(question, sources, broad, total_files)

    # Build message thread: system → past exchanges → current question
    messages = [{"role": "system", "content": SYSTEM_PROMPT}]
    if history:
        messages.extend(history)
    messages.append({"role": "user", "content": user_content})

    all_rate_limited = True
    for provider_name, url, key, model, extra in providers:
        any_token = False
        outcome = None
        for event_type, payload in _try_provider(url, key, model, messages, extra):
            if event_type == "token":
                any_token = True
                yield f"event: token\ndata: {json.dumps({'text': payload})}\n\n"
            elif event_type == "done":
                yield "event: done\ndata: {}\n\n"
                return
            elif event_type == "ratelimit":
                outcome = f"{provider_name}: rate-limited"
                break
            elif event_type == "error":
                outcome = f"{provider_name}: {payload}"
                all_rate_limited = False
                if any_token:
                    # Already streamed partial response, can't fail over
                    print(f"[chat] {outcome} (mid-answer)", file=sys.stderr)
                    yield f"event: error\ndata: {json.dumps({'message': FAILED_MESSAGE})}\n\n"
                    return
                break
        if outcome:
            print(f"[chat] {outcome}", file=sys.stderr)

    # Every provider failed. Details are in the logs; the user gets a readable message.
    final_msg = BUSY_MESSAGE if all_rate_limited else FAILED_MESSAGE
    yield f"event: error\ndata: {json.dumps({'message': final_msg})}\n\n"


@app.post("/api/chat")
def chat(request: ChatRequest):
    sources = [s.model_dump() for s in request.sources]
    return StreamingResponse(
        stream_response(request.question, sources, request.history, request.broad, request.total_files),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/api/chat")
def health():
    return {"status": "ok", "service": "Ocular AI"}
