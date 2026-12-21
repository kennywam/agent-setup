#!/usr/bin/env python3
"""Bounded, opt-in Pi/OpenAI-compatible gateway probes. No SDK or secrets on disk."""
import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

MAX_BODY = 2 * 1024 * 1024
STOP = {"authentication", "budget_or_credits", "rate_limited"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Failure(Exception):
    def __init__(self, kind, status=None, source=None):
        self.result = {"ok": False, "kind": kind}
        if status is not None:
            self.result["http_status"] = status
        if source is not None:
            self.result["limit_source"] = source


def classify(status, body):
    error = body.get("error", {}) if isinstance(body, dict) else {}
    error = error if isinstance(error, dict) else {}
    metadata = error.get("metadata")
    metadata = metadata if isinstance(metadata, dict) else {}
    source = metadata.get("limit_source")
    # Never print arbitrary upstream strings: they may contain credentials or payloads.
    source = source if source in ("openrouter_key_limit", "openrouter_credits") else None
    kind = {401: "authentication", 402: "budget_or_credits", 403: "permission_denied",
            404: "model_or_route_unavailable", 429: "rate_limited"}.get(status)
    if status == 429 and error.get("type") == "insufficient_quota":
        kind = "budget_or_credits"
    if not kind:
        kind = "upstream_failure" if status >= 500 else "request_rejected"
    return Failure(kind, status, source)


def decode(raw):
    try:
        return json.loads(raw)
    except (ValueError, UnicodeError):
        raise Failure("invalid_json") from None


def validate_base(base):
    url = urllib.parse.urlsplit(base)
    if (url.scheme != "https" and not (url.scheme == "http" and url.hostname in
            ("localhost", "127.0.0.1", "::1"))) or not url.hostname:
        raise ValueError("Use HTTPS, or explicit loopback HTTP for local tests.")
    if url.username or url.password or url.query or url.fragment:
        raise ValueError("Base URL must not contain credentials, query, or fragment.")
    if not url.path.rstrip('/').endswith('/v1'):
        raise ValueError("Base URL must end in /v1.")
    return base.rstrip('/')


class Client:
    def __init__(self, base, key, timeout):
        self.base = validate_base(base)
        self.key = key
        self.timeout = timeout
        self.opener = urllib.request.build_opener(NoRedirect())

    def request(self, path, payload=None, stream=False):
        req = urllib.request.Request(self.base + path,
            data=None if payload is None else json.dumps(payload).encode(),
            headers={"Authorization": "Bearer " + self.key,
                     "Content-Type": "application/json",
                     "Accept": "text/event-stream" if stream else "application/json"})
        try:
            with self.opener.open(req, timeout=self.timeout) as response:
                if stream:
                    return self.read_stream(response)
                raw = response.read(MAX_BODY + 1)
                if len(raw) > MAX_BODY:
                    raise Failure("response_too_large")
                body = decode(raw)
                if not isinstance(body, dict) or "error" in body:
                    raise Failure("unexpected_response")
                return body
        except urllib.error.HTTPError as exc:
            try:
                raw = exc.read(MAX_BODY + 1)
                body = decode(raw) if len(raw) <= MAX_BODY else {}
            except (Failure, OSError):
                body = {}
            finally:
                exc.close()
            raise classify(exc.code, body) from None
        except (urllib.error.URLError, OSError, TimeoutError):
            raise Failure("transport_or_timeout") from None

    @staticmethod
    def read_stream(response):
        if "text/event-stream" not in response.headers.get("Content-Type", "").lower():
            raise Failure("not_sse")
        size = 0
        done = False
        text = False
        data = []
        while True:
            raw = response.readline(MAX_BODY + 1)
            if not raw:
                break
            size += len(raw)
            if size > MAX_BODY:
                raise Failure("response_too_large")
            # SSE data is dispatched on a blank line; comments and other fields are ignored.
            if raw.rstrip(b'\r\n') == b'':
                if not data:
                    continue
                event = b'\n'.join(data)
                data = []
                if event == b'[DONE]':
                    done = True
                    break
                body = decode(event)
                if not isinstance(body, dict) or 'error' in body:
                    raise Failure("stream_error")
                choices = body.get('choices') or []
                if not isinstance(choices, list):
                    raise Failure('invalid_stream_chunk')
                for choice in choices:
                    if not isinstance(choice, dict):
                        continue
                    delta = choice.get('delta')
                    if isinstance(delta, dict) and isinstance(delta.get('content'), str) and delta['content']:
                        text = True
            elif raw.startswith(b'data:'):
                data.append(raw[5:].rstrip(b'\r\n').removeprefix(b' '))
        if not done or not text:
            raise Failure("incomplete_or_empty_stream")
        return {"ok": True}


def message(body):
    try:
        msg = body['choices'][0]['message']
        if not isinstance(msg, dict):
            raise TypeError()
        return msg
    except (KeyError, IndexError, TypeError):
        raise Failure("missing_chat_message") from None


def text_ok(msg):
    if not isinstance(msg.get('content'), str) or not msg['content'].strip():
        raise Failure("empty_text_or_token_limit")


def probe(client, model, max_tokens):
    base = {"model": model, "max_tokens": max_tokens}
    prompt = [{"role": "user", "content": "Reply with just OK."}]
    tool_prompt = [{"role": "user", "content": "Call the gateway_probe tool with value ping. Do not answer directly."}]
    tools = [{"type": "function", "function": {"name": "gateway_probe",
             "description": "Synthetic connectivity check; no side effects.", "parameters": {
             "type": "object", "properties": {"value": {"type": "string"}}, "required": ["value"]}}}]
    steps = {}
    def run(name, fn):
        try:
            fn()
            steps[name] = {"ok": True}
        except Failure as exc:
            steps[name] = exc.result
        return steps[name]['ok']
    if not run('chat', lambda: text_ok(message(client.request('/chat/completions',
            {**base, 'messages': prompt, 'stream': False})))):
        return steps
    if not run('stream', lambda: client.request('/chat/completions',
            {**base, 'messages': prompt, 'stream': True}, stream=True)):
        return steps
    assistant = {}
    def tool_call():
        msg = message(client.request('/chat/completions', {**base, 'messages': tool_prompt, 'tools': tools}))
        try:
            calls = msg['tool_calls']
            if not isinstance(calls, list) or len(calls) != 1:
                raise ValueError()
            call = calls[0]
            if (call['type'] != 'function' or call['function']['name'] != 'gateway_probe'
                    or not isinstance(call['id'], str) or not call['id']
                    or json.loads(call['function']['arguments']) != {'value': 'ping'}):
                raise ValueError()
        except (KeyError, IndexError, TypeError, ValueError):
            raise Failure('tool_call_invalid_or_unsupported') from None
        # Preserve the assistant response for the same-turn tool result; don't run any code.
        assistant.update(msg)
        assistant['role'] = 'assistant'
    if not run('tool_call', tool_call):
        return steps
    def tool_result():
        msgs = [*tool_prompt, assistant, {'role': 'tool', 'tool_call_id': assistant['tool_calls'][0]['id'],
                'content': 'Gateway probe succeeded; reply with OK.'}]
        text_ok(message(client.request('/chat/completions', {**base, 'messages': msgs, 'tools': tools})))
    run('tool_result', tool_result)
    return steps


def inspect(client, models, max_tokens, direct=False):
    report = {'listed_models': [], 'key_budget': None, 'models': {}, 'verified_models': []}
    try:
        rows = client.request('/models').get('data')
        if not isinstance(rows, list):
            raise Failure('invalid_model_list')
        report['listed_models'] = sorted({r['id'] for r in rows if isinstance(r, dict) and isinstance(r.get('id'), str)})
    except Failure as exc:
        report['catalogue_error'] = exc.result
        return report, 1
    if not direct:
        try:
            info = client.request('/key/info')
            safe_fields = ('max_budget_usd', 'spend_usd', 'rpm_limit', 'tpm_limit', 'max_parallel_requests', 'blocked')
            report['key_budget'] = {k: info[k] for k in safe_fields if k in info and
                                    (info[k] is None or type(info[k]) in (float, int, bool))}
        except Failure as exc:
            report['key_budget_error'] = exc.result
    if report.get('key_budget') and report['key_budget'].get('blocked'):
        report['probe_error'] = {'ok': False, 'kind': 'key_blocked'}
        return report, 1
    stopped = False
    for model in dict.fromkeys(models):
        if model not in report['listed_models']:
            report['models'][model] = {'listed': False, 'steps': {}, 'kind': 'not_listed_for_key'}
        elif stopped:
            report['models'][model] = {'listed': True, 'steps': {}, 'kind': 'not_tested_systemic_error'}
        else:
            steps = probe(client, model, max_tokens)
            report['models'][model] = {'listed': True, 'steps': steps}
            if len(steps) == 4 and all(step['ok'] for step in steps.values()):
                report['verified_models'].append(model)
            if any(step.get('kind') in STOP for step in steps.values()):
                stopped = True
    return report, int(bool(models) and len(report['verified_models']) != len(set(models)))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base-url', default=os.getenv('LLM_GATEWAY_BASE_URL'))
    parser.add_argument('--key-env', default='LLM_GATEWAY_API_KEY', help='Name of environment variable, never the key itself')
    parser.add_argument('--model', action='append', default=[], help='Explicitly authorize up to 4 inference requests for this exact model alias; repeat to test others')
    parser.add_argument('--max-tokens', type=int, default=256, choices=range(1, 513), metavar='1..512')
    parser.add_argument('--timeout', type=int, default=30, choices=range(1, 121), metavar='1..120')
    parser.add_argument('--direct', action='store_true', help='Skip LLMTrack-specific key info when testing the upstream separately')
    args = parser.parse_args(argv)
    if len(set(args.model)) > 10:
        parser.error('At most 10 explicit models per run')
    if args.direct and args.key_env == 'LLM_GATEWAY_API_KEY':
        parser.error('--direct requires a distinct upstream --key-env; never send the gateway key upstream')
    key = os.getenv(args.key_env)
    if not args.base_url or not key:
        parser.error('Set a base URL and the named API key environment variable')
    try:
        client = Client(args.base_url, key, args.timeout)
    except ValueError as exc:
        parser.error(str(exc))
    report, status = inspect(client, args.model, args.max_tokens, args.direct)
    print(json.dumps(report, indent=2))
    return status


if __name__ == '__main__':
    sys.exit(main())
