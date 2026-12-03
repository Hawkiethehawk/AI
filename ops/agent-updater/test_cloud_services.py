"""Offline coverage for official downloads and environment proxy selection."""

import importlib.util
import io
import json
import os
import socket
import tempfile
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from unittest import mock


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("agent_updater_cloud_services", HERE / "cloud-services.py")
cloud = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cloud)


def shell_zip(*, missing=(), corrupt=False):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_STORED) as archive:
        for name in ("napcat.mjs", "loadNapCat.js", "package.json"):
            if name not in missing:
                archive.writestr(name, b"fixture contents")
    data = bytearray(buffer.getvalue())
    if corrupt:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            first = archive.infolist()[0]
            offset = first.header_offset + 30 + len(first.filename.encode()) + len(first.extra)
        data[offset] ^= 1
    return bytes(data)


def http_error(code, *, headers=None, body=b"{}"):
    return urllib.error.HTTPError(
        "https://api.github.com/repos/AstrBotDevs/AstrBot/releases/latest",
        code, "fixture", headers or {}, io.BytesIO(body)
    )


class CloudServicesProxyTests(unittest.TestCase):
    def setUp(self):
        self.network = mock.patch.object(socket.socket, "connect", side_effect=AssertionError("network disabled"))
        self.network.start()
        self.addCleanup(self.network.stop)
        self.environment = mock.patch.dict(os.environ, {
            "HTTP_PROXY": "http://127.0.0.1:7890",
            "HTTPS_PROXY": "http://127.0.0.1:7890",
            "NO_PROXY": "127.0.0.1,localhost",
        }, clear=True)
        self.environment.start()
        self.addCleanup(self.environment.stop)
        # Test environment handling deterministically on Windows and Linux.
        self.proxies = mock.patch.object(urllib.request, "getproxies", side_effect=urllib.request.getproxies_environment)
        self.proxies.start()
        self.addCleanup(self.proxies.stop)

    def test_official_release_lookup_uses_environment_proxy_and_original_url(self):
        with mock.patch.object(urllib.request, "build_opener") as build:
            build.return_value.open.return_value = io.BytesIO(json.dumps({"tag_name": "v4.29.4"}).encode())
            self.assertEqual(cloud.latest_release("AstrBotDevs/AstrBot"), "4.29.4")
        handler = build.call_args.args[0]
        self.assertIsInstance(handler, urllib.request.ProxyHandler)
        self.assertEqual(handler.proxies["https"], "http://127.0.0.1:7890")
        request = build.return_value.open.call_args.args[0]
        self.assertEqual(request.full_url, "https://api.github.com/repos/AstrBotDevs/AstrBot/releases/latest")
        self.assertEqual(build.return_value.open.call_args.kwargs["timeout"], 30)

    def test_environment_proxy_honors_no_proxy_without_network(self):
        handler = urllib.request.ProxyHandler()
        with mock.patch.object(urllib.request, "proxy_bypass", side_effect=urllib.request.proxy_bypass_environment):
            local = urllib.request.Request("http://127.0.0.1:6185/")
            self.assertIsNone(handler.proxy_open(local, handler.proxies["http"], "http"))
            self.assertEqual(local.host, "127.0.0.1:6185")
            github = urllib.request.Request("https://api.github.com/repos/example/example/releases/latest")
            self.assertIsNone(handler.proxy_open(github, handler.proxies["https"], "https"))
            self.assertEqual(github.host, "127.0.0.1:7890")
            self.assertEqual(github._tunnel_host, "api.github.com")

    def test_absent_environment_proxy_allows_direct_connection(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(urllib.request.ProxyHandler().proxies, {})

    def test_release_proxy_failure_is_reported_without_unverified_fallback(self):
        with mock.patch.object(urllib.request, "build_opener") as build:
            build.return_value.open.side_effect = urllib.error.URLError("offline fixture")
            with self.assertRaisesRegex(RuntimeError, "official GitHub request failed"):
                cloud.latest_release("AstrBotDevs/AstrBot")
        build.assert_called_once()
        build.return_value.open.assert_called_once()

    def test_github_api_rate_limit_uses_official_redirect_with_environment_proxy(self):
        cases = [
            (403, {}, b'{"message":"API rate limit exceeded for this address"}',
             "https://github.com/AstrBotDevs/AstrBot/releases/tag/v4.29.4"),
            (403, {"X-RateLimit-Remaining": "0"}, b"{}", "/AstrBotDevs/AstrBot/releases/tag/v4.29.4"),
            (429, {"Retry-After": "60"}, b"{}", "/AstrBotDevs/AstrBot/releases/tag/4.29.4"),
            (403, {}, b'{"message":"You have exceeded a secondary rate limit"}',
             "/AstrBotDevs/AstrBot/releases/tag/v4.29.4"),
        ]
        for code, headers, body, location in cases:
            with self.subTest(code=code, headers=headers, body=body):
                api, redirect = mock.Mock(), mock.Mock()
                api.open.side_effect = http_error(code, headers=headers, body=body)
                redirect.open.side_effect = http_error(302, headers={"Location": location})
                with mock.patch.object(urllib.request, "build_opener", side_effect=[api, redirect]) as build:
                    self.assertEqual(cloud.latest_release("AstrBotDevs/AstrBot"), "4.29.4")
                self.assertEqual(build.call_count, 2)
                handler, no_redirect = build.call_args_list[1].args
                self.assertEqual(handler.proxies["https"], "http://127.0.0.1:7890")
                self.assertIsInstance(no_redirect, cloud.NoReleaseRedirect)
                self.assertIsNone(no_redirect.redirect_request(None, None, 302, "", {}, location))
                self.assertEqual(redirect.open.call_args.args[0].full_url,
                                 "https://github.com/AstrBotDevs/AstrBot/releases/latest")
                self.assertEqual(redirect.open.call_args.kwargs["timeout"], 30)
                redirect.open.assert_called_once()

    def test_non_limit_api_errors_do_not_use_redirect_fallback(self):
        cases = [
            (403, {}, b'{"message":"Resource not accessible"}'),
            (403, {"Retry-After": "5"}, b'{"message":"Forbidden"}'),
            (403, {}, b'{"message":"rate limit documentation"}'),
            (429, {}, b'{}'),
            (500, {"X-RateLimit-Remaining": "0"}, b'{"message":"rate limit exceeded"}'),
            (404, {}, b'{"message":"Not Found"}'),
        ]
        for code, headers, body in cases:
            with self.subTest(code=code, headers=headers, body=body), mock.patch.object(urllib.request, "build_opener") as build:
                build.return_value.open.side_effect = http_error(code, headers=headers, body=body)
                with self.assertRaisesRegex(RuntimeError, "official GitHub request failed"):
                    cloud.latest_release("AstrBotDevs/AstrBot")
                build.assert_called_once()

    def test_invalid_github_redirects_are_rejected_without_following(self):
        locations = [
            "http://github.com/AstrBotDevs/AstrBot/releases/tag/v4.29.4",
            "https://evil.example/AstrBotDevs/AstrBot/releases/tag/v4.29.4",
            "https://github.com.evil.example/AstrBotDevs/AstrBot/releases/tag/v4.29.4",
            "https://user:password@github.com/AstrBotDevs/AstrBot/releases/tag/v4.29.4",
            "https://github.com:443/AstrBotDevs/AstrBot/releases/tag/v4.29.4",
            "/AstrBotDevs/AnotherRepo/releases/tag/v4.29.4",
            "/AstrBotDevs/AstrBot/releases/tag/v4.29.4/extra",
            "/AstrBotDevs/AstrBot/releases/tag/v4.29.04",
            "/AstrBotDevs/AstrBot/releases/tag/v4.29.4%2Fextra",
            "/AstrBotDevs/AstrBot/releases/tag/v4.29.4?other=1",
            "/AstrBotDevs/AstrBot/releases/tag/v4.29.4#fragment",
            "//github.com/AstrBotDevs/AstrBot/releases/tag/v4.29.4",
            None,
        ]
        for location in locations:
            with self.subTest(location=location), mock.patch.object(urllib.request, "build_opener") as build:
                headers = {"Location": location} if location is not None else {}
                build.return_value.open.side_effect = http_error(302, headers=headers)
                with self.assertRaisesRegex(RuntimeError, "redirect"):
                    cloud.official_release_redirect("AstrBotDevs/AstrBot")
                build.return_value.open.assert_called_once()

    def test_rejects_invalid_repository_and_unexpected_release_responses(self):
        for repo in ("../AstrBot", "AstrBotDevs/..", "AstrBotDevs/AstrBot/extra", "AstrBotDevs/AstrBot?x=1"):
            with self.subTest(repo=repo):
                with self.assertRaisesRegex(RuntimeError, "Invalid GitHub repository"):
                    cloud.latest_release(repo)
                with self.assertRaisesRegex(RuntimeError, "Invalid GitHub repository"):
                    cloud.official_release_redirect(repo)
        with mock.patch.object(urllib.request, "build_opener") as build:
            build.return_value.open.return_value = io.BytesIO(b"[]")
            with self.assertRaisesRegex(RuntimeError, "not an object"):
                cloud.latest_release("AstrBotDevs/AstrBot")
            build.assert_called_once()

    def test_api_and_redirect_apply_same_semver_and_prerelease_rules(self):
        valid = {
            "v4.29.4": "4.29.4",
            "1.2.3-rc.1": "1.2.3-rc.1",
            "v1.2.3-rc.1+build.05": "1.2.3-rc.1+build.05",
        }
        invalid = ["v01.2.3", "v1.2.3-rc.01", "v1.2.3-..", " v1.2.3", "v1.2.3/extra", "v١.2.3"]
        for tag, expected in valid.items():
            with self.subTest(tag=tag), mock.patch.object(urllib.request, "build_opener") as build:
                build.return_value.open.return_value = io.BytesIO(json.dumps({"tag_name": tag}).encode())
                self.assertEqual(cloud.latest_release("AstrBotDevs/AstrBot"), expected)
                build.reset_mock()
                build.return_value.open.side_effect = http_error(302, headers={
                    "Location": f"/AstrBotDevs/AstrBot/releases/tag/{tag}"
                })
                self.assertEqual(cloud.official_release_redirect("AstrBotDevs/AstrBot"), expected)
        for tag in invalid:
            with self.subTest(tag=tag), mock.patch.object(urllib.request, "build_opener") as build:
                build.return_value.open.return_value = io.BytesIO(json.dumps({"tag_name": tag}).encode())
                with self.assertRaises(RuntimeError):
                    cloud.latest_release("AstrBotDevs/AstrBot")
                build.reset_mock()
                build.return_value.open.side_effect = http_error(302, headers={
                    "Location": f"/AstrBotDevs/AstrBot/releases/tag/{tag}"
                })
                with self.assertRaises(RuntimeError):
                    cloud.official_release_redirect("AstrBotDevs/AstrBot")

    def test_shell_download_uses_official_url_and_validates_archive(self):
        with tempfile.TemporaryDirectory(prefix=".cloud-services-test-", dir=HERE) as temp:
            folder = Path(temp).resolve()
            self.assertEqual(folder.parent, HERE)
            destination = folder / "shell.zip"
            with mock.patch.object(urllib.request, "build_opener") as build:
                build.return_value.open.return_value = io.BytesIO(shell_zip())
                cloud.download_shell("4.18.42", destination)
            handler = build.call_args.args[0]
            self.assertEqual(handler.proxies["https"], "http://127.0.0.1:7890")
            request = build.return_value.open.call_args.args[0]
            self.assertEqual(request.full_url, "https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.zip")
            self.assertEqual(build.return_value.open.call_args.kwargs["timeout"], 180)
            cloud.verify_shell_archive(destination)

    def test_shell_rejects_missing_entries_corrupt_contents_and_invalid_zip(self):
        cases = [
            (shell_zip(missing=("package.json",)), "missing required files"),
            (shell_zip(corrupt=True), "integrity check failed"),
            (b"not a zip", "not a valid zip"),
        ]
        with tempfile.TemporaryDirectory(prefix=".cloud-services-test-", dir=HERE) as temp:
            folder = Path(temp).resolve()
            self.assertEqual(folder.parent, HERE)
            for content, message in cases:
                with self.subTest(message=message), mock.patch.object(urllib.request, "build_opener") as build:
                    build.return_value.open.return_value = io.BytesIO(content)
                    with self.assertRaisesRegex(RuntimeError, message):
                        cloud.download_shell("4.18.42", folder / "shell.zip")


if __name__ == "__main__":
    unittest.main()
