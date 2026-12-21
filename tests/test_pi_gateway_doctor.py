import io
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import pi_gateway_doctor as doctor


def chat(content='OK', **kwargs):
    return {'choices': [{'message': {'role': 'assistant', 'content': content, **kwargs}}]}


class DoctorTests(unittest.TestCase):
    def test_classification_does_not_include_upstream_body(self):
        error = doctor.classify(402, {'error': {'message': 'secret token', 'metadata': {'limit_source': 'openrouter_credits'}}})
        self.assertEqual(error.result, {'ok': False, 'kind': 'budget_or_credits', 'http_status': 402, 'limit_source': 'openrouter_credits'})
        self.assertEqual(doctor.classify(429, {'error': {'type': 'insufficient_quota'}}).result['kind'], 'budget_or_credits')
        for status, code in [(401, 'authentication'), (403, 'permission_denied'), (404, 'model_or_route_unavailable'), (429, 'rate_limited'), (503, 'upstream_failure')]:
            self.assertEqual(doctor.classify(status, {}).result['kind'], code)

    def test_default_is_catalogue_only_and_budget_fields_are_filtered(self):
        client = Mock()
        client.request.side_effect = [{'data': [{'id': 'one'}, {'id': 'one'}]}, {'spend_usd': 0.1, 'owner_email': 'private', 'key_hint': 'secret'}]
        result, status = doctor.inspect(client, [], 128)
        self.assertEqual(status, 0)
        self.assertEqual(result['listed_models'], ['one'])
        self.assertEqual(result['key_budget'], {'spend_usd': 0.1})
        self.assertEqual(client.request.call_count, 2)

    def test_chat_stream_tool_roundtrip(self):
        client = Mock()
        call = {'id': 'call_1', 'type': 'function', 'function': {'name': 'gateway_probe', 'arguments': '{"value":"ping"}'}}
        client.request.side_effect = [{'data': [{'id': 'one'}]}, {}, chat(), {'ok': True}, chat(None, tool_calls=[call]), chat()]
        result, status = doctor.inspect(client, ['one'], 128)
        self.assertEqual(status, 0)
        self.assertEqual(result['verified_models'], ['one'])
        requests = client.request.call_args_list[2:]
        self.assertEqual(len(requests), 4)
        self.assertTrue(all(r.args[1]['max_tokens'] == 128 for r in requests))
        self.assertEqual(requests[-1].args[1]['messages'][-1]['tool_call_id'], 'call_1')

    def test_catalogue_absence_and_budget_stop(self):
        client = Mock()
        client.request.side_effect = [{'data': [{'id': 'a'}, {'id': 'b'}]}, {}, doctor.classify(402, {})]
        result, status = doctor.inspect(client, ['missing', 'a', 'b'], 128)
        self.assertEqual(status, 1)
        self.assertEqual(result['models']['missing']['kind'], 'not_listed_for_key')
        self.assertEqual(result['models']['b']['kind'], 'not_tested_systemic_error')
        self.assertEqual(client.request.call_count, 3)

    def test_tool_call_rejection_is_not_verified(self):
        client = Mock()
        client.request.side_effect = [chat(), {'ok': True}, chat('I cannot call tools')]
        steps = doctor.probe(client, 'model', 128)
        self.assertFalse(steps['tool_call']['ok'])
        self.assertNotIn('tool_result', steps)

    def test_base_validation(self):
        self.assertEqual(doctor.validate_base('https://example.com/api/v1/'), 'https://example.com/api/v1')
        for value in ['http://example.com/v1', 'https://user:password@example.com/v1', 'https://example.com/v1?key=x', 'https://example.com/api']:
            with self.assertRaises(ValueError):
                doctor.validate_base(value)

    def test_redirect_denied(self):
        self.assertIsNone(doctor.NoRedirect().redirect_request(None, None, 302, '', {}, 'https://elsewhere/v1'))

    def test_real_http_auth_status_and_redirect(self):
        seen = []
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_GET(self):
                seen.append((self.path, self.headers.get('Authorization')))
                if self.path == '/v1/models':
                    self.send_response(200)
                    body = b'{"data":[{"id":"mock"}]}'
                elif self.path == '/v1/key/info':
                    self.send_response(402)
                    body = b'{"error":{"message":"private","metadata":{"limit_source":"openrouter_key_limit"}}}'
                else:
                    self.send_response(302)
                    self.send_header('Location', '/v1/models')
                    body = b''
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(body)
        server = HTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = doctor.Client(f'http://127.0.0.1:{server.server_port}/v1', 'test-token', 2)
            self.assertEqual(client.request('/models')['data'][0]['id'], 'mock')
            with self.assertRaises(doctor.Failure) as error:
                client.request('/key/info')
            self.assertEqual(error.exception.result['limit_source'], 'openrouter_key_limit')
            with self.assertRaises(doctor.Failure):
                client.request('/redirect')
            self.assertEqual(seen, [('/v1/models', 'Bearer test-token'), ('/v1/key/info', 'Bearer test-token'), ('/v1/redirect', 'Bearer test-token')])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_stream(self):
        def stream(payload):
            response = io.BytesIO(payload)
            response.headers = {'Content-Type': 'text/event-stream; charset=utf-8'}
            return response
        payload = b': comment\r\ndata: {"choices":[{"delta":{"content":"OK"}}]}\r\n\r\ndata: [DONE]\n\n'
        self.assertEqual(doctor.Client.read_stream(stream(payload)), {'ok': True})
        for malformed in [b'data: [DONE]\n\n', payload.split(b'data: [DONE]')[0], b'data: {"error":{"message":"secret"}}\n\n']:
            with self.assertRaises(doctor.Failure):
                doctor.Client.read_stream(stream(malformed))


if __name__ == '__main__':
    unittest.main()
