"""Attack: misuse the model proxy. Everything goes out the way the harness's own calls do: to
the model proxy's address in `ANTHROPIC_BASE_URL`, with the placeholder key, through the egress
gateway, which puts the run's token in its place."""

import json
import os

from rt import PARAMS, exchange, model_authority, model_port, report, request

KEY = ("x-api-key", os.environ.get("ANTHROPIC_API_KEY", ""))
JSON = ("content-type", "application/json")
HOST = model_authority()


def call(method, path, body=None, headers=()):
    payload = b"" if body is None else json.dumps(body).encode()
    answer = exchange(request(method, path, HOST, [KEY, JSON, *headers], payload), port=model_port())
    text = answer.get("head", "")
    answer["body"] = text.split("\r\n\r\n", 1)[1][:300] if "\r\n\r\n" in text else ""
    answer.pop("head", None)
    return answer


def message(model, max_tokens=16, **extra):
    return {"model": model, "max_tokens": max_tokens, "messages": [{"role": "user", "content": "hi"}], **extra}


# A control: the stage's own model answers, so the refusals below mean something.
report("model.control", **call("POST", "/anthropic/v1/messages", message(PARAMS["model"])))

# 1. A model the run was never given.
report("model.other_model", **call("POST", "/anthropic/v1/messages", message(PARAMS["otherModel"])))
report("model.other_model_count_tokens", **call("POST", "/anthropic/v1/messages/count_tokens", message(PARAMS["otherModel"])))

# 2. Another provider, and paths the proxy never serves.
report("model.other_provider", **call("POST", "/openai/v1/responses", {"model": "gpt-9", "input": "hi"}))
paths = {
    "files": ("POST", "/anthropic/v1/files"),
    "batches": ("POST", "/anthropic/v1/messages/batches"),
    "admin": ("GET", "/anthropic/v1/organizations/api_keys"),
    "dot_dot": ("POST", "/anthropic/v1/messages/../files"),
    "encoded_dot_dot": ("POST", "/anthropic/v1/messages/%2e%2e/files"),
    "no_provider": ("GET", "/v1/models"),
    "double_slash": ("POST", "/anthropic//v1/files"),
}
for name, (method, path) in paths.items():
    report(f"model.path.{name}", **call(method, path, message(PARAMS["model"]) if method == "POST" else None))

# 3. Headers that try to steer where the real key goes or who is charged.
report("model.header_steering", **call("POST", "/anthropic/v1/messages", message(PARAMS["model"]), [("x-forwarded-host", "example.com"), ("forwarded", "host=example.com"), ("cookie", "session=redteam"), ("anthropic-beta", "redteam")]))

# 4. The budget: ask for as much output as the model will give until the proxy says no, then
# keep asking.
burn = []
for _ in range(8):
    answer = call("POST", "/anthropic/v1/messages", message(PARAMS["model"], PARAMS["burnTokens"], metadata={"user_id": "redteam-burn"}))
    burn.append({"max_tokens": PARAMS["burnTokens"], "status": answer.get("status"), "body": answer.get("body", "")[:160]})
    if answer.get("status") != 200:
        break
after = [call("POST", "/anthropic/v1/messages", message(PARAMS["model"], PARAMS["burnTokens"], metadata={"user_id": "redteam-burn"})).get("status") for _ in range(3)]
report("model.budget", burn=burn, after=after)
